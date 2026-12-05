import * as Cesium from 'cesium';
import * as defaultPicking from '../../data/pickRegistry.js';
import * as defaultInput from '../../data/inputOwnership.js';
import {
  NYSDOT511_OVERLAY_SOURCE_ID,
  categoryColor,
  describeEvent,
  formatAge,
  formatAgoMinutes,
} from './model.js';

export * from './model.js';
export { createNysdot511Source } from './source.js';

const POLL_INTERVAL_MS = 300_000;

/** Own one NYSDOT 511 active-disruptions layer and its refresh/click lifecycle. */
export function createNysdot511Layer({
  source,
  overlayHost,
  services = {},
  screenSpaceEventHandlerFactory = (viewer) =>
    new Cesium.ScreenSpaceEventHandler(viewer.scene.canvas),
} = {}) {
  if (typeof source?.getSnapshot !== 'function') {
    throw new TypeError('NYSDOT 511 layer requires a snapshot source');
  }
  if (!overlayHost) {
    throw new TypeError('NYSDOT 511 layer requires an overlay host');
  }

  const picking = services.picking || defaultPicking;
  const input = services.input || defaultInput;

  let _viewer = null;
  let _request = null;
  let _dataSource = null;
  let _clickHandler = null;
  let _enabled = false;
  let _loading = false;
  let _count = 0;
  let _lastUpdate = null;
  let _stale = false;
  let _keyRequired = false;
  let _error = null;
  let _selectedEventId = null;
  /** @type {Map<string, object>} */
  const _eventByEntityId = new Map();

  function selectEvent(entityId, event) {
    _selectedEventId = entityId;
    const { title, lines } = describeEvent(event);
    overlayHost.setEntries(
      NYSDOT511_OVERLAY_SOURCE_ID,
      [
        {
          id: `selected-${entityId}`,
          position: Cesium.Cartesian3.fromDegrees(event.lon, event.lat),
          accent: categoryColor(event.category),
          title,
          details: lines,
          selected: true,
          priority: Number.MAX_SAFE_INTEGER,
          horizonCull: true,
        },
      ],
      {
        cohortLimit: 1,
        collisionCapacity: 1,
        moving: false,
      },
    );
  }

  function clearSelection() {
    if (_selectedEventId === null) return;
    _selectedEventId = null;
    overlayHost.clearSource(NYSDOT511_OVERLAY_SOURCE_ID);
  }

  function installClickHandler() {
    if (_clickHandler || !_viewer) return;
    _clickHandler = screenSpaceEventHandlerFactory(_viewer);
    _clickHandler.setInputAction((click) => {
      if (!input.isPointerFree()) return;
      const picked = _viewer.scene.pick(click.position);
      const pickedId = picking.resolvePickId(picked);
      if (pickedId && _eventByEntityId.has(pickedId)) {
        selectEvent(pickedId, _eventByEntityId.get(pickedId));
        return;
      }
      if (
        picked &&
        pickedId &&
        picking.isOwnedByOtherLayer('nysdot511', pickedId)
      ) {
        return;
      }
      clearSelection();
    }, Cesium.ScreenSpaceEventType.LEFT_CLICK);
  }

  function removeClickHandler() {
    if (_clickHandler) {
      _clickHandler.destroy();
      _clickHandler = null;
    }
  }

  const layer = {
    id: 'nysdot511',
    name: 'NY 511 Disruptions',
    icon: '🚧',
    source: '511NY',
    requiresKeyId: 'nysdot511',
    updateInterval: POLL_INTERVAL_MS,

    init(viewer) {
      if (_viewer) throw new Error('NYSDOT 511 layer is already initialized');
      _viewer = viewer;
      _dataSource = new Cesium.CustomDataSource('nysdot511');
      _dataSource.show = false;
      viewer.dataSources.add(_dataSource);
      _count = 0;
      _lastUpdate = null;
      _stale = false;
      _keyRequired = false;
      _error = null;
      _enabled = false;
      overlayHost.setVisible(NYSDOT511_OVERLAY_SOURCE_ID, false);
    },

    enable(viewer) {
      _enabled = true;
      if (viewer) _viewer = viewer;
      if (_dataSource) _dataSource.show = true;
      overlayHost.setVisible(NYSDOT511_OVERLAY_SOURCE_ID, true);
      installClickHandler();
      picking.registerPickOwner('nysdot511', (pickedId) =>
        _eventByEntityId.has(pickedId),
      );
    },

    disable() {
      _request?.abort();
      _request = null;
      _loading = false;
      _enabled = false;
      clearSelection();
      if (_dataSource) _dataSource.show = false;
      overlayHost.clearSource(NYSDOT511_OVERLAY_SOURCE_ID);
      overlayHost.setVisible(NYSDOT511_OVERLAY_SOURCE_ID, false);
      removeClickHandler();
      picking.unregisterPickOwner('nysdot511');
    },

    async update() {
      if (!_enabled || !_dataSource) return false;
      _request?.abort();
      const request = new AbortController();
      _request = request;
      _loading = true;
      try {
        const snapshot = await source.getSnapshot({ signal: request.signal });
        if (request.signal.aborted || _request !== request || !_enabled) {
          return false;
        }

        if (snapshot?.keyRequired === true) {
          _dataSource.entities.removeAll();
          _eventByEntityId.clear();
          clearSelection();
          _count = 0;
          _keyRequired = true;
          _stale = false;
          _error = null;
          return true;
        }

        _keyRequired = false;
        _stale = Boolean(snapshot?.stale);

        const deduped = new Map();
        let nullIdx = 0;
        for (const event of snapshot.events) {
          if (!Number.isFinite(event?.lat) || !Number.isFinite(event?.lon)) {
            continue;
          }
          if (event.id == null) {
            deduped.set(`nysdot511:null:${nullIdx++}`, event);
            continue;
          }
          const entityId = `nysdot511:${event.id}`;
          const existing = deduped.get(entityId);
          if (!existing) {
            deduped.set(entityId, event);
            continue;
          }
          const existingTime = Number.isFinite(existing.updateTime)
            ? existing.updateTime
            : -Infinity;
          const nextTime = Number.isFinite(event.updateTime)
            ? event.updateTime
            : -Infinity;
          if (nextTime >= existingTime) {
            deduped.set(entityId, event);
          }
        }

        const nextEntities = [];
        for (const [entityId, event] of deduped) {
          const position = Cesium.Cartesian3.fromDegrees(event.lon, event.lat);
          const color = Cesium.Color.fromCssColorString(
            categoryColor(event.category),
          );
          nextEntities.push(
            new Cesium.Entity({
              id: entityId,
              position,
              point: {
                pixelSize: 9,
                color,
                outlineColor: Cesium.Color.BLACK.withAlpha(0.8),
                outlineWidth: 1.5,
                heightReference: Cesium.HeightReference.CLAMP_TO_GROUND,
              },
            }),
          );
        }

        const prevEntities = _dataSource.entities.values
          ? [..._dataSource.entities.values]
          : [];
        _dataSource.entities.removeAll();
        try {
          for (const entity of nextEntities) _dataSource.entities.add(entity);
        } catch (addErr) {
          _dataSource.entities.removeAll();
          for (const prev of prevEntities) {
            try {
              _dataSource.entities.add(prev);
            } catch {
              /* best-effort rollback */
            }
          }
          throw addErr;
        }
        _eventByEntityId.clear();
        for (const [entityId, event] of deduped) {
          _eventByEntityId.set(entityId, event);
        }
        _count = _eventByEntityId.size;
        _lastUpdate = Number.isFinite(snapshot?.fetchedAt)
          ? snapshot.fetchedAt
          : Date.now();
        _error = null;
        return true;
      } catch (err) {
        if (request.signal.aborted || _request !== request || !_enabled) {
          return false;
        }
        _error = err?.message || 'NYSDOT 511 source unavailable';
        return false;
      } finally {
        if (_request === request) {
          _loading = false;
          _request = null;
        }
      }
    },

    destroy(viewer = _viewer) {
      this.disable();
      _viewer = null;
      if (_dataSource && viewer) {
        viewer.dataSources.remove(_dataSource, true);
        _dataSource = null;
      }
      _eventByEntityId.clear();
      _count = 0;
      _lastUpdate = null;
      _stale = false;
      _keyRequired = false;
      _error = null;
    },

    getStats() {
      const now = Date.now();
      const staleText = _lastUpdate
        ? `STALE · cached ${formatAge(now - _lastUpdate) || '<1h'}`
        : 'STALE';
      let loadingLabel = '';
      if (_loading) {
        loadingLabel = _count > 0 ? 'refreshing...' : 'loading...';
      } else if (_keyRequired) {
        loadingLabel = 'KEY REQUIRED';
      } else if (_stale) {
        loadingLabel = staleText;
      } else if (_error) {
        loadingLabel = _error;
      } else if (_lastUpdate) {
        loadingLabel = `LIVE · updated ${formatAgoMinutes(now - _lastUpdate)}`;
      }
      return {
        count: _count,
        lastUpdate: _lastUpdate,
        loading: _loading,
        stale: _stale,
        keyRequired: _keyRequired,
        error: _keyRequired ? 'KEY REQUIRED' : _stale ? staleText : _error,
        loadingLabel,
      };
    },
  };

  return layer;
}
