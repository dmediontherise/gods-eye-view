import test from 'node:test';
import assert from 'node:assert/strict';
import * as Cesium from 'cesium';
import {
  createNysdot511Source,
  createNysdot511Layer,
  categoryColor,
  describeEvent,
} from './index.js';
import {
  registerPickOwner,
  unregisterPickOwner,
  isOwnedByOtherLayer,
} from '../../data/pickRegistry.js';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { DATA_CREDITS } from '../../data/dataCredits.js';
import { KEY_SETUP_KEYS } from '../../keySetupCore.mjs';

function makeViewer() {
  const dataSources = [];
  let pickResult = null;
  return {
    dataSources: {
      add(ds) {
        dataSources.push(ds);
      },
      remove(ds) {
        const idx = dataSources.indexOf(ds);
        if (idx >= 0) dataSources.splice(idx, 1);
      },
    },
    scene: {
      canvas: {},
      pick() {
        return pickResult;
      },
      setPickResult(v) {
        pickResult = v;
      },
    },
    _dataSources: dataSources,
  };
}

function makeOverlayHost() {
  const visible = new Map();
  const entries = new Map();
  let clears = 0;
  return {
    setVisible(id, v) {
      visible.set(id, v);
    },
    setEntries(id, list) {
      entries.set(id, list);
    },
    clearSource(id) {
      clears++;
      entries.delete(id);
    },
    get visible() {
      return visible;
    },
    get entries() {
      return entries;
    },
    get clears() {
      return clears;
    },
  };
}

test('createNysdot511Source fetches /api/nysdot511 no-store and handles no_key, HTTP errors, and malformed bodies', async () => {
  const seen = [];
  const okSource = createNysdot511Source({
    fetchImpl: async (url, init) => {
      seen.push({ url, init });
      return Response.json({
        fetchedAt: 1000,
        stale: false,
        ttlMs: 300_000,
        count: 1,
        events: [{ id: 'E1', lat: 42.65, lon: -73.75 }],
      });
    },
  });
  const ok = await okSource.getSnapshot();
  assert.equal(seen[0].url, '/api/nysdot511');
  assert.equal(seen[0].init.cache, 'no-store');
  assert.equal(ok.events.length, 1);

  const noKeySource = createNysdot511Source({
    fetchImpl: async () =>
      new Response(JSON.stringify({ error: 'no_key' }), { status: 503 }),
  });
  assert.deepEqual(await noKeySource.getSnapshot(), { keyRequired: true });

  const errSource = createNysdot511Source({
    fetchImpl: async () =>
      new Response(JSON.stringify({ error: 'bad' }), { status: 502 }),
  });
  await assert.rejects(() => errSource.getSnapshot(), /502/);

  const malformedSource = createNysdot511Source({
    fetchImpl: async () => Response.json({ count: 0 }),
  });
  await assert.rejects(
    () => malformedSource.getSnapshot(),
    /Malformed NYSDOT 511 snapshot/,
  );
});

test('categoryColor returns distinct hex colors for all five categories and neutral fallback', () => {
  const categories = [
    'Incident',
    'Closure',
    'Construction',
    'Restriction',
    'Special Event',
  ];
  const colors = categories.map((c) => categoryColor(c));
  for (const hex of colors) {
    assert.match(hex, /^#[0-9a-f]{6}$/i);
  }
  assert.equal(new Set(colors).size, categories.length);
  const fallback = categoryColor('Other');
  assert.match(fallback, /^#[0-9a-f]{6}$/i);
  assert.equal(colors.includes(fallback), false);
});

test('describeEvent formats full events and omits null optional fields', () => {
  const full = describeEvent({
    id: 'E1',
    category: 'Incident',
    code: 'ACCIDENT',
    road: 'I-87',
    direction: 'Northbound',
    lanesAffected: 2,
    laneImpact: '2 lanes closed',
    startTime: Date.UTC(2026, 10, 29, 10, 0, 0),
    endTime: Date.UTC(2026, 10, 29, 12, 0, 0),
  });
  assert.equal(full.title, 'ACCIDENT');
  assert.ok(
    full.lines.some((l) => l.includes('I-87') && l.includes('Northbound')),
  );
  assert.ok(
    full.lines.some((l) => l.includes('2') && l.includes('2 lanes closed')),
  );
  assert.ok(full.lines.some((l) => l.startsWith('Starts 2026-11-29T10:00:00')));
  assert.ok(full.lines.some((l) => l.startsWith('Ends 2026-11-29T12:00:00')));

  const minimal = describeEvent({
    id: 'E2',
    category: 'Closure',
    code: null,
    road: null,
    direction: null,
    lanesAffected: null,
    laneImpact: null,
    startTime: Date.UTC(2026, 10, 29, 10, 0, 0),
    endTime: null,
  });
  assert.equal(minimal.title, 'Closure');
  assert.ok(minimal.lines.includes('No end time'));
  assert.equal(
    minimal.lines.some((l) => /\bnull\b/i.test(l)),
    false,
  );
});

test('createNysdot511Layer renders points colored by category, clears prior snapshot, and reports KEY REQUIRED / STALE / LIVE', async () => {
  let nextResponse = () =>
    new Response(JSON.stringify({ error: 'no_key' }), { status: 503 });
  const source = createNysdot511Source({
    fetchImpl: async () => nextResponse(),
  });
  const overlayHost = makeOverlayHost();
  const viewer = makeViewer();
  const layer = createNysdot511Layer({
    source,
    overlayHost,
    screenSpaceEventHandlerFactory: () => ({
      setInputAction() {},
      destroy() {},
    }),
  });

  assert.equal(layer.id, 'nysdot511');
  assert.equal(layer.requiresKeyId, 'nysdot511');
  assert.equal(layer.updateInterval, 300_000);

  layer.init(viewer);
  layer.enable(viewer);

  // KEY REQUIRED
  await layer.update(viewer);
  let stats = layer.getStats();
  assert.equal(stats.keyRequired, true);
  assert.equal(stats.loadingLabel, 'KEY REQUIRED');
  assert.equal(stats.count, 0);

  // LIVE
  nextResponse = () =>
    Response.json({
      fetchedAt: Date.now() - 60_000,
      stale: false,
      ttlMs: 300_000,
      count: 2,
      events: [
        { id: '1', category: 'Incident', code: 'INC', lat: 42.65, lon: -73.75 },
        { id: '2', category: 'Closure', code: 'CLS', lat: 43.0, lon: -76.1 },
      ],
    });
  await layer.update(viewer);
  stats = layer.getStats();
  assert.equal(stats.keyRequired, false);
  assert.equal(stats.stale, false);
  assert.equal(stats.count, 2);
  assert.ok(stats.loadingLabel.startsWith('LIVE'));
  assert.equal(viewer._dataSources[0].entities.values.length, 2);

  const firstPos =
    viewer._dataSources[0].entities.values[0].position.getValue();
  const firstCarto = Cesium.Cartographic.fromCartesian(firstPos);
  assert.ok(
    Math.abs(Cesium.Math.toDegrees(firstCarto.latitude) - 42.65) < 1e-6,
  );
  assert.ok(
    Math.abs(Cesium.Math.toDegrees(firstCarto.longitude) - -73.75) < 1e-6,
  );

  // STALE and clears previous snapshot points
  nextResponse = () =>
    Response.json({
      fetchedAt: Date.now() - 600_000,
      stale: true,
      ttlMs: 300_000,
      count: 1,
      events: [
        {
          id: '3',
          category: 'Construction',
          code: 'CON',
          lat: 42.9,
          lon: -78.8,
        },
      ],
    });
  await layer.update(viewer);
  stats = layer.getStats();
  assert.equal(stats.stale, true);
  assert.equal(stats.count, 1);
  assert.ok(stats.loadingLabel.startsWith('STALE'));
  assert.equal(viewer._dataSources[0].entities.values.length, 1);

  const entityColor =
    viewer._dataSources[0].entities.values[0].point.color.getValue();
  assert.deepEqual(
    entityColor,
    Cesium.Color.fromCssColorString(categoryColor('Construction')),
  );

  layer.destroy(viewer);
});

test('clicking a point opens a card, yields when pointer is taken, ignores other layer picks, and manages pick ownership', async () => {
  const overlayHost = makeOverlayHost();
  const viewer = makeViewer();
  let clickCb = null;
  let pointerFree = true;

  const layer = createNysdot511Layer({
    source: {
      async getSnapshot() {
        return {
          fetchedAt: Date.now(),
          stale: false,
          events: [
            {
              id: 'E99',
              category: 'Incident',
              code: 'CRASH',
              road: 'I-87',
              direction: 'NB',
              lanesAffected: 1,
              laneImpact: 'Lane closed',
              startTime: Date.UTC(2026, 10, 29, 10, 0, 0),
              endTime: null,
              lat: 42.65,
              lon: -73.75,
            },
          ],
        };
      },
    },
    overlayHost,
    services: {
      input: {
        isPointerFree: () => pointerFree,
      },
    },
    screenSpaceEventHandlerFactory: () => ({
      setInputAction(cb) {
        clickCb = cb;
      },
      destroy() {
        clickCb = null;
      },
    }),
  });

  layer.init(viewer);
  layer.enable(viewer);
  await layer.update(viewer);

  // Pick owner registered on enable
  assert.equal(isOwnedByOtherLayer('flights', 'nysdot511:E99'), true);

  // Clicking point opens card
  viewer.scene.setPickResult({ id: { id: 'nysdot511:E99' } });
  clickCb({ position: { x: 10, y: 20 } });
  const cards = overlayHost.entries.get('nysdot511');
  assert.equal(cards.length, 1);
  assert.equal(cards[0].title, 'CRASH');
  assert.ok(cards[0].details.includes('No end time'));
  const cardCarto = Cesium.Cartographic.fromCartesian(cards[0].position);
  assert.ok(Math.abs(Cesium.Math.toDegrees(cardCarto.latitude) - 42.65) < 1e-6);
  assert.ok(
    Math.abs(Cesium.Math.toDegrees(cardCarto.longitude) - -73.75) < 1e-6,
  );

  // Clicking a sibling layer's pick leaves our card open
  registerPickOwner('other-layer', (id) => id === 'other:1');
  try {
    viewer.scene.setPickResult({ id: 'other:1' });
    clickCb({ position: { x: 15, y: 25 } });
    assert.equal(overlayHost.entries.get('nysdot511').length, 1);
  } finally {
    unregisterPickOwner('other-layer');
  }

  // When pointer is taken, click yields and does not clear card
  pointerFree = false;
  viewer.scene.setPickResult(null);
  clickCb({ position: { x: 0, y: 0 } });
  assert.equal(overlayHost.entries.get('nysdot511').length, 1);

  // Empty space with free pointer clears card
  pointerFree = true;
  clickCb({ position: { x: 0, y: 0 } });
  assert.equal(overlayHost.entries.has('nysdot511'), false);

  // Disable unregisters pick owner
  layer.disable();
  assert.equal(isOwnedByOtherLayer('flights', 'nysdot511:E99'), false);
});

test('C1: update deduplicates repeated event ids by newest updateTime and preserves null-id events', async () => {
  let snapshot = {
    fetchedAt: Date.now(),
    stale: false,
    events: [
      {
        id: 'DUP-1',
        category: 'Incident',
        updateTime: 100,
        lat: 42.65,
        lon: -73.75,
      },
      {
        id: 'DUP-1',
        category: 'Closure',
        updateTime: 200,
        lat: 42.65,
        lon: -73.75,
      },
    ],
  };
  const overlayHost = makeOverlayHost();
  const viewer = makeViewer();
  const layer = createNysdot511Layer({
    source: {
      async getSnapshot() {
        return snapshot;
      },
    },
    overlayHost,
    screenSpaceEventHandlerFactory: () => ({
      setInputAction() {},
      destroy() {},
    }),
  });
  layer.init(viewer);
  layer.enable(viewer);

  await layer.update(viewer);
  assert.equal(layer.getStats().error, null);
  assert.equal(layer.getStats().count, 1);
  assert.equal(viewer._dataSources[0].entities.values.length, 1);
  assert.deepEqual(
    viewer._dataSources[0].entities.values[0].point.color.getValue(),
    Cesium.Color.fromCssColorString(categoryColor('Closure')),
  );

  // First event is newer
  snapshot = {
    fetchedAt: Date.now(),
    stale: false,
    events: [
      {
        id: 'DUP-2',
        category: 'Incident',
        updateTime: 300,
        lat: 42.65,
        lon: -73.75,
      },
      {
        id: 'DUP-2',
        category: 'Closure',
        updateTime: 100,
        lat: 42.65,
        lon: -73.75,
      },
    ],
  };
  await layer.update(viewer);
  assert.equal(layer.getStats().error, null);
  assert.equal(layer.getStats().count, 1);
  assert.equal(viewer._dataSources[0].entities.values.length, 1);
  assert.deepEqual(
    viewer._dataSources[0].entities.values[0].point.color.getValue(),
    Cesium.Color.fromCssColorString(categoryColor('Incident')),
  );

  // Two events with null id render as two entities
  snapshot = {
    fetchedAt: Date.now(),
    stale: false,
    events: [
      {
        id: null,
        category: 'Incident',
        updateTime: 100,
        lat: 42.65,
        lon: -73.75,
      },
      { id: null, category: 'Closure', updateTime: 200, lat: 43.0, lon: -76.1 },
    ],
  };
  await layer.update(viewer);
  assert.equal(layer.getStats().count, 2);
  assert.equal(viewer._dataSources[0].entities.values.length, 2);
});

test('C1 robustness: failed entity add keeps previous snapshot entities and sets error', async () => {
  let snapshot = {
    fetchedAt: Date.now(),
    stale: false,
    events: [{ id: 'KEEP-1', category: 'Incident', lat: 42.65, lon: -73.75 }],
  };
  const overlayHost = makeOverlayHost();
  const viewer = makeViewer();
  const layer = createNysdot511Layer({
    source: {
      async getSnapshot() {
        return snapshot;
      },
    },
    overlayHost,
    screenSpaceEventHandlerFactory: () => ({
      setInputAction() {},
      destroy() {},
    }),
  });
  layer.init(viewer);
  layer.enable(viewer);
  await layer.update(viewer);
  assert.equal(viewer._dataSources[0].entities.values.length, 1);

  const entities = viewer._dataSources[0].entities;
  const origAdd = entities.add.bind(entities);
  let threw = false;
  entities.add = (entity) => {
    if (!threw) {
      threw = true;
      throw new Error('boom on add');
    }
    return origAdd(entity);
  };

  snapshot = {
    fetchedAt: Date.now(),
    stale: false,
    events: [{ id: 'NEW-1', category: 'Closure', lat: 43.0, lon: -76.1 }],
  };
  const ok = await layer.update(viewer);
  assert.equal(ok, false);
  assert.match(layer.getStats().error, /boom on add/);
  assert.equal(viewer._dataSources[0].entities.values.length, 1);
  assert.equal(
    viewer._dataSources[0].entities.values[0].id,
    'nysdot511:KEEP-1',
  );
});

test('C3: superseded update finishing first does not clear loading while newer update is in flight', async () => {
  const resolvers = [];
  const layer = createNysdot511Layer({
    source: {
      getSnapshot() {
        return new Promise((resolve) => resolvers.push(resolve));
      },
    },
    overlayHost: makeOverlayHost(),
    screenSpaceEventHandlerFactory: () => ({
      setInputAction() {},
      destroy() {},
    }),
  });
  const viewer = makeViewer();
  layer.init(viewer);
  layer.enable(viewer);

  const p1 = layer.update(viewer);
  const p2 = layer.update(viewer);
  assert.equal(layer.getStats().loading, true);

  resolvers[0]({ fetchedAt: Date.now(), stale: false, events: [] });
  await p1;
  assert.equal(layer.getStats().loading, true);

  resolvers[1]({ fetchedAt: Date.now(), stale: false, events: [] });
  await p2;
  assert.equal(layer.getStats().loading, false);
});

test('M1: source throws 503 error when 503 body is not no_key', async () => {
  const source = createNysdot511Source({
    fetchImpl: async () =>
      new Response(JSON.stringify({ error: 'upstream_down' }), { status: 503 }),
  });
  await assert.rejects(() => source.getSnapshot(), /503/);
});

test('M2: update skips events with non-finite coordinates and counts only valid ones', async () => {
  const viewer = makeViewer();
  const layer = createNysdot511Layer({
    source: {
      async getSnapshot() {
        return {
          fetchedAt: Date.now(),
          stale: false,
          events: [
            { id: 'BAD', category: 'Incident', lat: null, lon: -73.75 },
            { id: 'GOOD', category: 'Incident', lat: 42.65, lon: -73.75 },
          ],
        };
      },
    },
    overlayHost: makeOverlayHost(),
    screenSpaceEventHandlerFactory: () => ({
      setInputAction() {},
      destroy() {},
    }),
  });
  layer.init(viewer);
  layer.enable(viewer);
  await layer.update(viewer);
  assert.equal(layer.getStats().count, 1);
  assert.equal(viewer._dataSources[0].entities.values.length, 1);
});

test('M3: getStats().error exposes KEY REQUIRED and STALE labels', async () => {
  let next = { keyRequired: true };
  const viewer = makeViewer();
  const layer = createNysdot511Layer({
    source: {
      async getSnapshot() {
        return next;
      },
    },
    overlayHost: makeOverlayHost(),
    screenSpaceEventHandlerFactory: () => ({
      setInputAction() {},
      destroy() {},
    }),
  });
  layer.init(viewer);
  layer.enable(viewer);
  await layer.update(viewer);
  assert.equal(layer.getStats().error, 'KEY REQUIRED');

  next = { fetchedAt: Date.now() - 60_000, stale: true, events: [] };
  await layer.update(viewer);
  assert.ok(layer.getStats().error.startsWith('STALE'));
});

test('M4: describeEvent includes 0 lanesAffected when laneImpact is present', () => {
  const { lines } = describeEvent({
    id: 'M4',
    category: 'Construction',
    lanesAffected: 0,
    laneImpact: 'Lane closed',
    startTime: Date.UTC(2026, 10, 29, 10, 0, 0),
    endTime: null,
  });
  assert.ok(lines.some((l) => l.includes('0') && l.includes('Lane closed')));
});

test('M5: PANEL_GROUPS places nysdot511 in the same group as earthquakes', () => {
  const source = readFileSync(
    new URL('../../ui/layerPanel.js', import.meta.url),
    'utf8',
  );
  const declarations = source.slice(
    source.indexOf('const PANEL_GROUPS ='),
    source.indexOf('const PANEL_POSITIONS ='),
  );
  const order = JSON.parse(
    runInNewContext(`${declarations}\nJSON.stringify(PANEL_ORDER)`),
  );
  const earthquakes = order.find(({ id }) => id === 'earthquakes');
  const matches = order.filter(({ id }) => id === 'nysdot511');
  assert.ok(earthquakes);
  assert.equal(matches.length, 1);
  assert.equal(matches[0].label, earthquakes.label);
});

test('M6: DATA_CREDITS includes nysdot511 linking to 511ny.org', () => {
  const entry = DATA_CREDITS.find((c) => c.key === 'nysdot511');
  assert.ok(entry);
  assert.ok(entry.html.includes('511ny.org'));
});

test('M7: KEY_SETUP_KEYS includes nysdot511 with expected envVars', () => {
  const entry = KEY_SETUP_KEYS.find((k) => k.id === 'nysdot511');
  assert.ok(entry);
  assert.deepEqual(entry.envVars, [
    'NYSDOT_511_USERNAME',
    'NYSDOT_511_PASSWORD',
  ]);
});

test('M2: keyRequired snapshot clears previously rendered entities and resets count to 0', async () => {
  let nextSnapshot = {
    fetchedAt: Date.now(),
    stale: false,
    events: [
      { id: 'A1', category: 'Incident', lat: 42.65, lon: -73.75 },
      { id: 'A2', category: 'Closure', lat: 43.0, lon: -76.1 },
    ],
  };
  const viewer = makeViewer();
  const layer = createNysdot511Layer({
    source: {
      async getSnapshot() {
        return nextSnapshot;
      },
    },
    overlayHost: makeOverlayHost(),
    screenSpaceEventHandlerFactory: () => ({
      setInputAction() {},
      destroy() {},
    }),
  });
  layer.init(viewer);
  layer.enable(viewer);

  await layer.update(viewer);
  assert.equal(viewer._dataSources[0].entities.values.length, 2);
  assert.equal(layer.getStats().count, 2);

  nextSnapshot = { keyRequired: true };
  await layer.update(viewer);
  assert.equal(viewer._dataSources[0].entities.values.length, 0);
  assert.equal(layer.getStats().count, 0);
});

test('Tie: equal updateTime keeps the later event in snapshot.events for entity and click card', async () => {
  const overlayHost = makeOverlayHost();
  const viewer = makeViewer();
  let clickCb = null;
  const layer = createNysdot511Layer({
    source: {
      async getSnapshot() {
        return {
          fetchedAt: Date.now(),
          stale: false,
          events: [
            {
              id: 'TIE-1',
              category: 'Incident',
              code: 'FIRST_CODE',
              updateTime: 500,
              lat: 42.65,
              lon: -73.75,
            },
            {
              id: 'TIE-1',
              category: 'Closure',
              code: 'SECOND_CODE',
              updateTime: 500,
              lat: 42.65,
              lon: -73.75,
            },
          ],
        };
      },
    },
    overlayHost,
    screenSpaceEventHandlerFactory: () => ({
      setInputAction(cb) {
        clickCb = cb;
      },
      destroy() {
        clickCb = null;
      },
    }),
  });
  layer.init(viewer);
  layer.enable(viewer);
  await layer.update(viewer);

  assert.equal(viewer._dataSources[0].entities.values.length, 1);
  assert.deepEqual(
    viewer._dataSources[0].entities.values[0].point.color.getValue(),
    Cesium.Color.fromCssColorString(categoryColor('Closure')),
  );

  viewer.scene.setPickResult({ id: { id: 'nysdot511:TIE-1' } });
  clickCb({ position: { x: 10, y: 20 } });
  const cards = overlayHost.entries.get('nysdot511');
  assert.equal(cards.length, 1);
  assert.equal(cards[0].title, 'SECOND_CODE');
});

test('Id zero: numeric id 0 is treated as a real id and merged by newest updateTime', async () => {
  const viewer = makeViewer();
  const layer = createNysdot511Layer({
    source: {
      async getSnapshot() {
        return {
          fetchedAt: Date.now(),
          stale: false,
          events: [
            {
              id: 0,
              category: 'Incident',
              code: 'OLD_ZERO',
              updateTime: 100,
              lat: 42.65,
              lon: -73.75,
            },
            {
              id: 0,
              category: 'Closure',
              code: 'NEW_ZERO',
              updateTime: 200,
              lat: 42.65,
              lon: -73.75,
            },
          ],
        };
      },
    },
    overlayHost: makeOverlayHost(),
    screenSpaceEventHandlerFactory: () => ({
      setInputAction() {},
      destroy() {},
    }),
  });
  layer.init(viewer);
  layer.enable(viewer);
  await layer.update(viewer);

  assert.equal(layer.getStats().count, 1);
  assert.equal(viewer._dataSources[0].entities.values.length, 1);
  assert.deepEqual(
    viewer._dataSources[0].entities.values[0].point.color.getValue(),
    Cesium.Color.fromCssColorString(categoryColor('Closure')),
  );
});
