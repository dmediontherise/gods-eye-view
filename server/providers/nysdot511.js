import path from 'node:path';
import { promises as fsp } from 'node:fs';

import { readResponseJsonCapped } from './common/http.js';

const UPSTREAM_ORIGIN = 'https://nysdot.carsprogram.org';
const UPSTREAM_HOST = 'nysdot.carsprogram.org';
const UPSTREAM_EVENTS_URL = `${UPSTREAM_ORIGIN}/carsapi_v1/api/events`;
const PAGE_LIMIT = 500;
const MAX_PAGES = 20;
const MAX_PAGE_BYTES = 20 * 1024 * 1024;
const TTL_MS = 5 * 60_000;

function parseTimeMs(value) {
  if (value == null || value === '') return null;
  if (typeof value === 'object' && !Array.isArray(value)) {
    // The live feed wraps times as { time: <epoch ms>, timeZoneId, ... }.
    return 'time' in value ? parseTimeMs(value.time) : null;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (/^-?\d+(\.\d+)?$/.test(trimmed)) {
      const num = Number(trimmed);
      return Number.isFinite(num) ? num : null;
    }
    const ms = Date.parse(trimmed);
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

function finiteNumberOrNull(value) {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const num = Number(trimmed);
    return Number.isFinite(num) ? num : null;
  }
  return null;
}

function stringOrNull(value) {
  if (value == null) return null;
  const str = String(value).trim();
  return str.length > 0 ? str : null;
}

function firstOf(value) {
  return Array.isArray(value) ? value[0] : value;
}

function canonicalCategory(value) {
  const str = stringOrNull(value);
  if (str === null) return null;
  return str.charAt(0).toUpperCase() + str.slice(1).toLowerCase();
}

function pointCoordinates(geometry) {
  if (geometry?.type !== 'Point' || !Array.isArray(geometry.coordinates)) {
    return { lat: null, lon: null };
  }
  return {
    lon: finiteNumberOrNull(geometry.coordinates[0]),
    lat: finiteNumberOrNull(geometry.coordinates[1]),
  };
}

function extractEventsArray(body) {
  if (Array.isArray(body)) return body;
  if (body && typeof body === 'object') {
    for (const value of Object.values(body)) {
      if (Array.isArray(value)) return value;
    }
  }
  return [];
}

function parseNextLink(linkHeader) {
  if (!linkHeader || typeof linkHeader !== 'string') return null;
  for (const part of linkHeader.split(',')) {
    const match = part.match(/^\s*<([^>]+)>\s*;\s*(.+)$/);
    if (!match) continue;
    if (/\brel\s*=\s*(?:"next"|'next'|next(?=\s|;|$))/i.test(match[2])) {
      return match[1].trim();
    }
  }
  return null;
}

/**
 * Normalize a raw NYSDOT 511 event into a compact record.
 * Returns null if latitude or longitude is missing or not finite.
 */
export function normalizeNysdotEvent(raw) {
  if (!raw || typeof raw !== 'object') return null;

  // Documented shape: `details` object, top-level `locations`. Live shape:
  // `details` array whose first entry holds the locations.
  const firstDetail = firstOf(raw.details);
  const details =
    firstDetail && typeof firstDetail === 'object' ? firstDetail : {};
  const location = firstOf(details.locations ?? raw.locations);
  const geo = location?.['primary-location']?.['geo-location'];
  let lat = finiteNumberOrNull(geo?.latitude);
  let lon = finiteNumberOrNull(geo?.longitude);
  if (lat === null || lon === null) {
    ({ lat, lon } = pointCoordinates(raw.geometry));
  }
  if (lat === null || lon === null) return null;

  const lanes = firstOf(details.lanes);

  const counties = Array.isArray(raw.counties)
    ? raw.counties.map((c) => String(c))
    : raw.counties != null
      ? [String(raw.counties)]
      : [];

  return {
    id: raw['event-id'] != null ? String(raw['event-id']) : null,
    category: canonicalCategory(raw.headline?.category),
    code: stringOrNull(raw.headline?.code),
    priority: finiteNumberOrNull(raw.priority),
    description: stringOrNull(raw.description),
    lat,
    lon,
    road: stringOrNull(location?.['route-designator']),
    direction: stringOrNull(location?.['link-direction']),
    lanesAffected: finiteNumberOrNull(
      lanes?.['lanes-affected'] ?? lanes?.['total-affected'],
    ),
    laneImpact: stringOrNull(lanes?.['lanes-impact-type']),
    counties,
    startTime: parseTimeMs(details['start-time']),
    endTime: parseTimeMs(details['end-time']),
    updateTime: parseTimeMs(details['update-time'] ?? raw['update-time']),
  };
}

/**
 * Return true only when a normalized NYSDOT event is an active disruption:
 * happening now (startTime <= now and endTime missing or > now) AND
 * (category is Incident/Closure or laneImpact matches /clos/i).
 */
export function isActiveDisruption(event, now = Date.now()) {
  if (!event || typeof event !== 'object') return false;
  if (event.startTime == null || event.startTime > now) return false;
  if (event.endTime != null && event.endTime <= now) return false;

  const category = String(event.category ?? '').toLowerCase();
  if (category === 'incident' || category === 'closure') {
    return true;
  }
  if (event.laneImpact && /clos/i.test(String(event.laneImpact))) {
    return true;
  }
  return false;
}

/**
 * NYSDOT 511 live events proxy with a memory + 5-minute disk cache.
 * Upstream: https://nysdot.carsprogram.org/carsapi_v1/api/events
 *
 * Routes:
 *   GET /api/nysdot511        → {fetchedAt, stale, ttlMs, count, events}
 *   GET /api/nysdot511/status → {hasKey, lastFetch, count, stale, ttlMs}
 *
 * Keyless (missing NYSDOT_511_USERNAME or NYSDOT_511_PASSWORD):
 *   /api/nysdot511 → 503 {error:'no_key'}; status → {hasKey:false}.
 *   Upstream is never touched without both credentials.
 *
 * @returns {import('vite').Plugin}
 */
export function nysdot511Proxy() {
  const CACHE_DIR = path.join(process.cwd(), '.gev-cache');
  const CACHE_PATH = path.join(CACHE_DIR, 'nysdot511.json');

  /** @type {?{at: number, truncated?: boolean, events: Array<object>}} */
  let mem = null;
  /** @type {?Promise<void>} */
  let diskReadPromise = null;
  /** @type {?Promise<?{at: number, truncated?: boolean, events: Array<object>}>} */
  let inflight = null;
  let lastAttemptAt = null;
  let lastRefreshErrorCode = null;

  const readCredentials = () => {
    const username = String(process.env.NYSDOT_511_USERNAME || '').trim();
    const password = String(process.env.NYSDOT_511_PASSWORD || '').trim();
    return username && password ? { username, password } : null;
  };

  function readDiskOnce() {
    if (!diskReadPromise) {
      diskReadPromise = (async () => {
        try {
          const parsed = JSON.parse(await fsp.readFile(CACHE_PATH, 'utf8'));
          if (Number.isFinite(parsed?.at) && Array.isArray(parsed?.events)) {
            mem = parsed;
          }
        } catch {
          /* no disk cache yet */
        }
      })();
    }
    return diskReadPromise;
  }

  async function writeDisk(entry) {
    try {
      await fsp.mkdir(CACHE_DIR, { recursive: true });
      await fsp.writeFile(CACHE_PATH, JSON.stringify(entry), 'utf8');
    } catch (err) {
      console.warn(
        '[nysdot511-proxy] cache write failed:',
        err?.message || 'error',
      );
    }
  }

  async function fetchAllPages(creds) {
    const token = Buffer.from(
      `${creds.username}:${creds.password}`,
      'utf8',
    ).toString('base64');
    const headers = {
      Authorization: `Basic ${token}`,
      Accept: 'application/json',
    };

    const normalized = [];
    let url = `${UPSTREAM_EVENTS_URL}?limit=${PAGE_LIMIT}&offset=0`;
    let truncated = false;

    for (let page = 0; page < MAX_PAGES && url; page++) {
      const res = await fetch(url, {
        headers,
        signal: AbortSignal.timeout(30_000),
      });
      if (res.status === 401 || res.status === 403) {
        const authErr = new Error(`HTTP ${res.status}`);
        authErr.code = 'AUTH_FAILED';
        throw authErr;
      }
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }

      const body = await readResponseJsonCapped(res, MAX_PAGE_BYTES);
      const rawEvents = extractEventsArray(body);
      for (const raw of rawEvents) {
        const event = normalizeNysdotEvent(raw);
        if (event) normalized.push(event);
      }

      const nextRaw = parseNextLink(res.headers.get('link'));
      if (!nextRaw) break;

      let parsedNext;
      try {
        parsedNext = new URL(nextRaw, url);
      } catch {
        break;
      }
      if (parsedNext.host !== UPSTREAM_HOST) break;
      // The live feed advertises its next page over plain http; credentials
      // only ever travel over https, so upgrade same-host links.
      if (parsedNext.protocol === 'http:') parsedNext.protocol = 'https:';
      if (parsedNext.protocol !== 'https:') break;
      if (page + 1 >= MAX_PAGES) {
        truncated = true;
        console.warn(
          `[nysdot511-proxy] pagination capped at ${MAX_PAGES} pages; response truncated`,
        );
        break;
      }
      url = parsedNext.toString();
    }

    const now = Date.now();
    const events = normalized.filter((event) => isActiveDisruption(event, now));
    return { at: now, truncated, events };
  }

  function buildPayload(entry, stale) {
    const now = Date.now();
    const events = entry.events.filter((event) =>
      isActiveDisruption(event, now),
    );
    return {
      fetchedAt: entry.at,
      stale,
      ttlMs: TTL_MS,
      count: events.length,
      truncated: Boolean(entry.truncated),
      events,
    };
  }

  const installMiddleware = (server) => {
    server.middlewares.use('/api/nysdot511', async (req, res) => {
      const sendJson = (status, obj) => {
        if (res.headersSent) return;
        res.writeHead(status, {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store',
        });
        res.end(JSON.stringify(obj));
      };

      try {
        const subPath = String(req.url || '').split('?')[0];
        const creds = readCredentials();
        await readDiskOnce();

        if (subPath === '/status') {
          if (!creds) {
            sendJson(200, {
              hasKey: false,
              lastFetch: null,
              count: null,
              stale: false,
              ttlMs: TTL_MS,
            });
            return;
          }
          sendJson(200, {
            hasKey: true,
            lastFetch: mem ? mem.at : null,
            count: mem ? mem.events.length : null,
            stale: mem ? Date.now() - mem.at >= TTL_MS : false,
            ttlMs: TTL_MS,
          });
          return;
        }

        if (!creds) {
          sendJson(503, { error: 'no_key' });
          return;
        }

        const entry = mem;
        if (entry && Date.now() - entry.at < TTL_MS) {
          sendJson(200, buildPayload(entry, false));
          return;
        }
        if (lastAttemptAt !== null && Date.now() - lastAttemptAt < TTL_MS) {
          if (entry) {
            sendJson(200, buildPayload(entry, true));
          } else if (lastRefreshErrorCode === 'AUTH_FAILED') {
            sendJson(502, { error: 'auth_failed' });
          } else {
            sendJson(502, {
              error: 'nysdot511 fetch failed and no cache available',
            });
          }
          return;
        }

        if (!inflight) {
          lastRefreshErrorCode = null;
          inflight = fetchAllPages(creds)
            .then(async (fresh) => {
              mem = fresh;
              lastAttemptAt = fresh.at;
              await writeDisk(fresh);
              return fresh;
            })
            .catch((err) => {
              lastAttemptAt = Date.now();
              lastRefreshErrorCode = err?.code || null;
              console.warn(
                `[nysdot511-proxy] refresh failed (${err?.code || err?.message || 'error'}) — serving cache if any`,
              );
              return null;
            })
            .finally(() => {
              inflight = null;
            });
        }

        const pending = inflight;
        const fresh = await pending;
        if (fresh) {
          sendJson(200, buildPayload(fresh, false));
        } else if (entry) {
          sendJson(200, buildPayload(entry, true));
        } else if (lastRefreshErrorCode === 'AUTH_FAILED') {
          sendJson(502, { error: 'auth_failed' });
        } else {
          sendJson(502, {
            error: 'nysdot511 fetch failed and no cache available',
          });
        }
      } catch (err) {
        console.warn('[nysdot511-proxy] error:', err?.code || 'proxy_error');
        sendJson(500, { error: 'nysdot511 proxy error' });
      }
    });
  };

  return {
    name: 'nysdot511-proxy',
    configureServer: installMiddleware,
    configurePreviewServer: installMiddleware,
  };
}
