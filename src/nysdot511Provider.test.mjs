import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fsp } from 'node:fs';
import {
  nysdot511Proxy,
  normalizeNysdotEvent,
  isActiveDisruption,
} from 'gods-eye-view/server/providers/nysdot511';

function install(plugin, hook = 'configureServer') {
  const routes = new Map();
  plugin[hook]({
    middlewares: {
      use(route, handler) {
        routes.set(route, handler);
      },
    },
  });
  assert.equal(routes.size, 1);
  assert.ok(routes.has('/api/nysdot511'));
  return async (url = '/', method = 'GET') => {
    const res = {
      headersSent: false,
      writeHead(status, headers) {
        Object.assign(this, { status, headers, headersSent: true });
      },
      end(body) {
        this.body = body;
      },
    };
    await [...routes.values()][0]({ url, method }, res);
    return res;
  };
}

function isolate(t, env = {}) {
  for (const [name, value] of Object.entries(env)) {
    const previous = process.env[name];
    t.after(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  t.mock.method(fsp, 'readFile', async () => {
    throw Error('no disk cache');
  });
  t.mock.method(fsp, 'mkdir', async () => {});
  t.mock.method(fsp, 'writeFile', async () => {});
  t.mock.method(console, 'warn', () => {});
}

const json = (res) => JSON.parse(res.body);

function rawEvent(overrides = {}) {
  const now = Date.now();
  return {
    'event-id': 'NY-100',
    description: 'Right lane closed on I-87.',
    priority: 1,
    headline: { category: 'Incident', code: 'INC' },
    details: {
      'start-time': now - 60_000,
      'end-time': now + 600_000,
      'update-time': now - 30_000,
      lanes: { 'lanes-affected': 1, 'lanes-impact-type': 'Lane closed' },
    },
    counties: ['Albany'],
    locations: [
      {
        'route-designator': 'I-87',
        'link-direction': 'Northbound',
        'primary-location': {
          'geo-location': { latitude: 42.6526, longitude: -73.7562 },
        },
      },
    ],
    ...overrides,
  };
}

test('nysdot511Proxy mounts /api/nysdot511 on both configureServer and configurePreviewServer', () => {
  const plugin = nysdot511Proxy();
  assert.equal(plugin.name, 'nysdot511-proxy');
  install(plugin, 'configureServer');
  install(plugin, 'configurePreviewServer');
});

test('keyless mode returns 503 no_key and status hasKey:false without calling fetch', async (t) => {
  isolate(t, { NYSDOT_511_USERNAME: '   ', NYSDOT_511_PASSWORD: '' });
  let fetchCalls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    fetchCalls++;
    throw new Error('must not fetch');
  });

  const request = install(nysdot511Proxy());
  const dataRes = await request('/');
  assert.equal(dataRes.status, 503);
  assert.deepEqual(json(dataRes), { error: 'no_key' });

  const statusRes = await request('/status');
  assert.equal(statusRes.status, 200);
  assert.equal(json(statusRes).hasKey, false);
  assert.equal(fetchCalls, 0);
});

test('upstream requests use Basic auth, limit=500, offset=, follow relative and absolute Link rel="next" up to 20 pages with truncated flag, and block foreign hosts', async (t) => {
  isolate(t, {
    NYSDOT_511_USERNAME: 'demo-user',
    NYSDOT_511_PASSWORD: 'demo-password',
  });
  const expectedToken = Buffer.from('demo-user:demo-password').toString(
    'base64',
  );
  const seenUrls = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    seenUrls.push(url);
    const parsed = new URL(url);
    assert.ok(
      url.startsWith('https://nysdot.carsprogram.org/carsapi_v1/api/events?'),
    );
    assert.equal(parsed.searchParams.get('limit'), '500');
    assert.ok(parsed.searchParams.has('offset'));
    assert.equal(parsed.username, '');
    assert.equal(parsed.password, '');
    assert.equal(init.headers.Authorization, `Basic ${expectedToken}`);

    if (seenUrls.length === 1) {
      return new Response(JSON.stringify([rawEvent({ 'event-id': 'E1' })]), {
        status: 200,
        headers: {
          'Content-Type': 'application/json',
          Link: '</carsapi_v1/api/events?limit=500&offset=500>; rel="next"',
        },
      });
    }
    return new Response(
      JSON.stringify({
        events: [rawEvent({ 'event-id': 'E2' })],
      }),
      {
        status: 200,
        headers: {
          'Content-Type': 'application/json',
          Link: '<https://evil.example.com/carsapi_v1/api/events?limit=500&offset=1000>; rel="next"',
        },
      },
    );
  });

  const request = install(nysdot511Proxy());
  const res = await request('/');
  assert.equal(res.status, 200);
  assert.deepEqual(seenUrls, [
    'https://nysdot.carsprogram.org/carsapi_v1/api/events?limit=500&offset=0',
    'https://nysdot.carsprogram.org/carsapi_v1/api/events?limit=500&offset=500',
  ]);
  const body = json(res);
  assert.equal(body.count, 2);
  assert.equal(body.truncated, false);
  assert.deepEqual(
    body.events.map((e) => e.id),
    ['E1', 'E2'],
  );

  // Verify 20-page hard cap sets truncated: true when Link rel="next" continues
  let pageCalls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    pageCalls++;
    return new Response(
      JSON.stringify([rawEvent({ 'event-id': `P${pageCalls}` })]),
      {
        status: 200,
        headers: {
          'Content-Type': 'application/json',
          Link: `<https://nysdot.carsprogram.org/carsapi_v1/api/events?limit=500&offset=${pageCalls * 500}>; rel="next"`,
        },
      },
    );
  });
  const cappedReq = install(nysdot511Proxy());
  const cappedRes = await cappedReq('/');
  assert.equal(cappedRes.status, 200);
  assert.equal(pageCalls, 20);
  assert.equal(json(cappedRes).truncated, true);
});

test('secrets never appear in response body, headers, or console output on success or error', async (t) => {
  const secretUser = 'sentinel-user-9817';
  const secretPass = 'sentinel-pass-4421';
  const secretToken = Buffer.from(`${secretUser}:${secretPass}`).toString(
    'base64',
  );
  isolate(t, {
    NYSDOT_511_USERNAME: secretUser,
    NYSDOT_511_PASSWORD: secretPass,
  });

  const logs = [];
  for (const method of ['log', 'warn', 'error']) {
    t.mock.method(console, method, (...args) => {
      logs.push(
        args
          .map((a) => (typeof a === 'string' ? a : JSON.stringify(a)))
          .join(' '),
      );
    });
  }

  const assertNoSecrets = (res) => {
    const serialized = JSON.stringify({
      headers: res.headers,
      body: res.body,
      logs,
    });
    for (const secret of [secretUser, secretPass, secretToken]) {
      assert.equal(serialized.includes(secret), false);
    }
  };

  t.mock.method(globalThis, 'fetch', async () => Response.json([rawEvent()]));
  const okReq = install(nysdot511Proxy());
  assertNoSecrets(await okReq('/'));
  assertNoSecrets(await okReq('/status'));

  t.mock.method(
    globalThis,
    'fetch',
    async () => new Response('upstream error', { status: 500 }),
  );
  const errReq = install(nysdot511Proxy());
  assertNoSecrets(await errReq('/'));
  assertNoSecrets(await errReq('/status'));
});

test('normalizeNysdotEvent reads nested locations coordinates, rejects top-level-only and invalid coords, and keeps 0', () => {
  const iso = '2026-11-29T10:00:00Z';
  const isoMs = Date.parse(iso);
  const normalized = normalizeNysdotEvent({
    'event-id': 'E1',
    description: 'Crash on I-87 NB',
    priority: 1,
    headline: { category: 'Incident', code: 'Crash' },
    counties: ['Albany'],
    details: {
      'start-time': iso,
      'end-time': null,
      'update-time': '2026-11-29T10:05:00Z',
      lanes: { 'lanes-affected': 1, 'lanes-impact-type': 'Lane closed' },
    },
    locations: [
      {
        'route-designator': 'I-87',
        'link-direction': 'Northbound',
        'primary-location': {
          'geo-location': { latitude: 42.65, longitude: -73.75 },
        },
      },
    ],
  });

  assert.deepEqual(Object.keys(normalized), [
    'id',
    'category',
    'code',
    'priority',
    'description',
    'lat',
    'lon',
    'road',
    'direction',
    'lanesAffected',
    'laneImpact',
    'counties',
    'startTime',
    'endTime',
    'updateTime',
  ]);
  assert.equal(normalized.id, 'E1');
  assert.equal(normalized.lat, 42.65);
  assert.equal(normalized.lon, -73.75);
  assert.equal(normalized.road, 'I-87');
  assert.equal(normalized.direction, 'Northbound');
  assert.equal(normalized.lanesAffected, 1);
  assert.equal(normalized.laneImpact, 'Lane closed');
  assert.equal(normalized.startTime, isoMs);
  assert.equal(normalized.endTime, null);

  // locations as single object also works
  const objLocations = normalizeNysdotEvent({
    'event-id': 'E2',
    locations: {
      'route-designator': 'I-90',
      'link-direction': 'Eastbound',
      'primary-location': {
        'geo-location': { latitude: 0, longitude: 0 },
      },
    },
  });
  assert.equal(objLocations.lat, 0);
  assert.equal(objLocations.lon, 0);
  assert.equal(objLocations.road, 'I-90');

  // Top-level-only geo without locations geo must return null
  const topLevelOnlyKey = 'primary' + '-location';
  assert.equal(
    normalizeNysdotEvent({
      'event-id': 'TOP-ONLY',
      [topLevelOnlyKey]: {
        'geo-location': { latitude: 42.65, longitude: -73.75 },
      },
      locations: [{ 'route-designator': 'I-87' }],
    }),
    null,
  );

  // Invalid coordinate values return null
  for (const bad of ['', '   ', [], null, undefined, 'not-a-number', NaN]) {
    assert.equal(
      normalizeNysdotEvent(
        rawEvent({
          locations: [
            {
              'primary-location': {
                'geo-location': { latitude: bad, longitude: -73.75 },
              },
            },
          ],
        }),
      ),
      null,
    );
    assert.equal(
      normalizeNysdotEvent(
        rawEvent({
          locations: [
            {
              'primary-location': {
                'geo-location': { latitude: 42.65, longitude: bad },
              },
            },
          ],
        }),
      ),
      null,
    );
  }
});

test('isActiveDisruption filters active incidents and closures accurately', () => {
  const now = 1_700_000_000_000;
  const base = {
    startTime: now - 60_000,
    endTime: now + 60_000,
    category: 'Incident',
    laneImpact: 'Shoulder work',
  };

  assert.equal(
    isActiveDisruption({ ...base, category: 'Incident' }, now),
    true,
  );
  assert.equal(isActiveDisruption({ ...base, category: 'Closure' }, now), true);
  assert.equal(
    isActiveDisruption(
      { ...base, category: 'Construction', laneImpact: 'Lane closed' },
      now,
    ),
    true,
  );
  assert.equal(
    isActiveDisruption(
      { ...base, category: 'Construction', laneImpact: 'Shoulder work' },
      now,
    ),
    false,
  );
  assert.equal(
    isActiveDisruption({ ...base, startTime: now + 10_000 }, now),
    false,
  );
  assert.equal(isActiveDisruption({ ...base, endTime: now - 1 }, now), false);
  assert.equal(
    isActiveDisruption(
      { ...base, category: 'Special Event', laneImpact: 'None' },
      now,
    ),
    false,
  );
});

test('GET /api/nysdot511 caches for 5 min, single-flights concurrent requests, writes disk cache, and serves stale on failure', async (t) => {
  isolate(t, {
    NYSDOT_511_USERNAME: 'u',
    NYSDOT_511_PASSWORD: 'p',
  });

  let writtenPath = null;
  let writtenBody = null;
  t.mock.method(fsp, 'writeFile', async (filePath, content) => {
    writtenPath = filePath;
    writtenBody = JSON.parse(content);
  });

  let fetchCalls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    fetchCalls++;
    await new Promise((r) => setTimeout(r, 15));
    return Response.json([
      rawEvent({ 'event-id': 'ACTIVE-1' }),
      rawEvent({
        'event-id': 'SPEC-1',
        headline: { category: 'Special Event', code: 'SE' },
        details: {
          'start-time': Date.now() - 10_000,
          'end-time': Date.now() + 60_000,
          lanes: [{ 'lanes-affected': 0, 'lanes-impact-type': 'None' }],
        },
      }),
    ]);
  });

  const request = install(nysdot511Proxy());
  const [r1, r2] = await Promise.all([request('/'), request('/')]);
  assert.equal(fetchCalls, 1);
  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);

  const b1 = json(r1);
  assert.equal(b1.ttlMs, 300_000);
  assert.equal(b1.stale, false);
  assert.equal(b1.truncated, false);
  assert.equal(b1.count, 1);
  assert.equal(b1.events.length, 1);
  assert.equal(b1.events[0].id, 'ACTIVE-1');
  assert.ok(
    writtenPath.endsWith('.gev-cache/nysdot511.json') ||
      writtenPath.endsWith('.gev-cache\\nysdot511.json'),
  );
  assert.equal(writtenBody.events.length, 1);

  // Second request within 5 minutes makes no new upstream call
  const r3 = await request('/');
  assert.equal(r3.status, 200);
  assert.equal(fetchCalls, 1);
  const b3 = json(r3);
  assert.equal(b3.stale, false);
  assert.equal(b3.fetchedAt, b1.fetchedAt);

  // Expired TTL + failed upstream → serves stale: true
  const realNow = Date.now;
  let offset = 300_001;
  t.mock.method(Date, 'now', () => realNow() + offset);
  t.mock.method(globalThis, 'fetch', async () => {
    fetchCalls++;
    return new Response('down', { status: 503 });
  });
  const r4 = await request('/');
  assert.equal(r4.status, 200);
  const b4 = json(r4);
  assert.equal(b4.stale, true);
  assert.equal(b4.count, 1);
  assert.equal(fetchCalls, 2);
});

test('failed upstream refresh starts a 5-minute backoff window for 500 and 401 before retrying', async (t) => {
  isolate(t, { NYSDOT_511_USERNAME: 'u', NYSDOT_511_PASSWORD: 'p' });
  const realNow = Date.now;
  let offset = 0;
  t.mock.method(Date, 'now', () => realNow() + offset);

  let fetchCalls500 = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    fetchCalls500++;
    return new Response('', { status: 500 });
  });
  const req500 = install(nysdot511Proxy());
  for (let i = 0; i < 5; i++) {
    const res = await req500('/');
    assert.equal(res.status, 502);
    assert.equal(res.body.includes('nysdot.carsprogram.org'), false);
  }
  assert.equal(fetchCalls500, 1);

  offset += 300_001;
  const retryRes = await req500('/');
  assert.equal(retryRes.status, 502);
  assert.equal(fetchCalls500, 2);

  // Same 5-minute backoff for 401 auth_failed
  let fetchCalls401 = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    fetchCalls401++;
    return new Response('', { status: 401 });
  });
  const req401 = install(nysdot511Proxy());
  for (let i = 0; i < 5; i++) {
    const res = await req401('/');
    assert.equal(res.status, 502);
    assert.deepEqual(json(res), { error: 'auth_failed' });
  }
  assert.equal(fetchCalls401, 1);
});

test('concurrent cold-start requests share one disk-cache read without calling fetch', async (t) => {
  isolate(t, { NYSDOT_511_USERNAME: 'u', NYSDOT_511_PASSWORD: 'p' });
  const cachedEvent = normalizeNysdotEvent(rawEvent({ 'event-id': 'DISK-1' }));
  let readCalls = 0;
  t.mock.method(fsp, 'readFile', async () => {
    readCalls++;
    await new Promise((r) => setTimeout(r, 20));
    return JSON.stringify({
      at: Date.now() - 10_000,
      truncated: false,
      events: [cachedEvent],
    });
  });

  let fetchCalls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    fetchCalls++;
    return new Response('down', { status: 503 });
  });

  const request = install(nysdot511Proxy());
  const [r1, r2] = await Promise.all([request('/'), request('/')]);
  assert.equal(readCalls, 1);
  assert.equal(fetchCalls, 0);
  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);
  assert.deepEqual(
    json(r1).events.map((e) => e.id),
    ['DISK-1'],
  );
  assert.deepEqual(
    json(r2).events.map((e) => e.id),
    ['DISK-1'],
  );
});

test('uncached upstream failures return 502 with no upstream URL, and 401/403 returns auth_failed', async (t) => {
  isolate(t, { NYSDOT_511_USERNAME: 'u', NYSDOT_511_PASSWORD: 'p' });

  t.mock.method(
    globalThis,
    'fetch',
    async () => new Response('', { status: 401 }),
  );
  const authReq = install(nysdot511Proxy());
  const authRes = await authReq('/');
  assert.equal(authRes.status, 502);
  assert.deepEqual(json(authRes), { error: 'auth_failed' });

  t.mock.method(
    globalThis,
    'fetch',
    async () => new Response('', { status: 500 }),
  );
  const errReq = install(nysdot511Proxy());
  const errRes = await errReq('/');
  assert.equal(errRes.status, 502);
  assert.equal(errRes.body.includes('nysdot.carsprogram.org'), false);
});

test('normalizeNysdotEvent handles array details.lanes, multiple counties, numeric event-id, and update-time', () => {
  const updateIso = '2026-11-29T10:05:00Z';
  const normalized = normalizeNysdotEvent({
    'event-id': 9001,
    description: 'Lane closure on I-90',
    priority: 2,
    headline: { category: 'Construction', code: 'Roadwork' },
    counties: ['Albany', 'Rensselaer'],
    details: {
      'start-time': '2026-11-29T10:00:00Z',
      'end-time': null,
      'update-time': updateIso,
      lanes: [
        { 'lanes-affected': 2, 'lanes-impact-type': 'Lane closed' },
        { 'lanes-affected': 1, 'lanes-impact-type': 'Shoulder closed' },
      ],
    },
    locations: [
      {
        'route-designator': 'I-90',
        'link-direction': 'Eastbound',
        'primary-location': {
          'geo-location': { latitude: 42.66, longitude: -73.74 },
        },
      },
    ],
  });

  assert.equal(normalized.id, '9001');
  assert.deepEqual(normalized.counties, ['Albany', 'Rensselaer']);
  assert.equal(normalized.lanesAffected, 2);
  assert.equal(normalized.laneImpact, 'Lane closed');
  assert.equal(normalized.updateTime, Date.parse(updateIso));
});

test('backoff while a stale cache exists makes one upstream request across three sequential GETs and serves stale: true', async (t) => {
  isolate(t, { NYSDOT_511_USERNAME: 'u', NYSDOT_511_PASSWORD: 'p' });
  const cachedEvent = normalizeNysdotEvent(rawEvent({ 'event-id': 'STALE-1' }));
  t.mock.method(fsp, 'readFile', async () =>
    JSON.stringify({
      at: Date.now() - 300_001,
      truncated: false,
      events: [cachedEvent],
    }),
  );

  let fetchCalls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    fetchCalls++;
    return new Response('upstream error', { status: 500 });
  });

  const request = install(nysdot511Proxy());
  for (let i = 0; i < 3; i++) {
    const res = await request('/');
    assert.equal(res.status, 200);
    const body = json(res);
    assert.equal(body.stale, true);
    assert.deepEqual(
      body.events.map((e) => e.id),
      ['STALE-1'],
    );
  }
  assert.equal(fetchCalls, 1);
});

test('M4: Link rel="next" with plain http on the upstream host is upgraded to https and followed', async (t) => {
  isolate(t, { NYSDOT_511_USERNAME: 'u', NYSDOT_511_PASSWORD: 'p' });
  const seenUrls = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    seenUrls.push(url);
    const link =
      seenUrls.length === 1
        ? '<http://nysdot.carsprogram.org/carsapi_v1/api/events?limit=500&offset=500>; rel="next"'
        : '<http://evil.example/carsapi_v1/api/events?limit=500&offset=1000>; rel="next"';
    return new Response(
      JSON.stringify([rawEvent({ 'event-id': `M4-${seenUrls.length}` })]),
      {
        status: 200,
        headers: { 'Content-Type': 'application/json', Link: link },
      },
    );
  });

  const request = install(nysdot511Proxy());
  const res = await request('/');
  assert.equal(res.status, 200);
  assert.deepEqual(seenUrls, [
    'https://nysdot.carsprogram.org/carsapi_v1/api/events?limit=500&offset=0',
    'https://nysdot.carsprogram.org/carsapi_v1/api/events?limit=500&offset=500',
  ]);
  assert.deepEqual(
    json(res).events.map((e) => e.id),
    ['M4-1', 'M4-2'],
  );
});

test('M5: cached disk snapshot re-applies isActiveDisruption at serve time', async (t) => {
  isolate(t, { NYSDOT_511_USERNAME: 'u', NYSDOT_511_PASSWORD: 'p' });
  const now = Date.now();
  const active = normalizeNysdotEvent(rawEvent({ 'event-id': 'M5-ACTIVE' }));
  const expired = normalizeNysdotEvent(
    rawEvent({
      'event-id': 'M5-EXPIRED',
      details: {
        'start-time': now - 120_000,
        'end-time': now - 1_000,
        lanes: { 'lanes-affected': 1, 'lanes-impact-type': 'Lane closed' },
      },
    }),
  );
  t.mock.method(fsp, 'readFile', async () =>
    JSON.stringify({
      at: now - 10_000,
      truncated: false,
      events: [active, expired],
    }),
  );

  let fetchCalls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    fetchCalls++;
    throw new Error('must not fetch');
  });

  const request = install(nysdot511Proxy());
  const res = await request('/');
  assert.equal(res.status, 200);
  assert.equal(fetchCalls, 0);
  const body = json(res);
  assert.deepEqual(
    body.events.map((e) => e.id),
    ['M5-ACTIVE'],
  );
  assert.equal(body.count, 1);
});

test('M6: malformed disk cache missing finite at or events array is ignored and upstream is fetched', async (t) => {
  isolate(t, { NYSDOT_511_USERNAME: 'u', NYSDOT_511_PASSWORD: 'p' });
  for (const badPayload of [{ events: [] }, { at: 1 }]) {
    t.mock.method(fsp, 'readFile', async () => JSON.stringify(badPayload));
    let fetchCalls = 0;
    t.mock.method(globalThis, 'fetch', async () => {
      fetchCalls++;
      return Response.json([rawEvent({ 'event-id': 'M6-FRESH' })]);
    });

    const request = install(nysdot511Proxy());
    const res = await request('/');
    assert.equal(res.status, 200);
    assert.equal(fetchCalls, 1);
    assert.deepEqual(
      json(res).events.map((e) => e.id),
      ['M6-FRESH'],
    );
  }
});

test('M6: malformed disk cache {"events":[]} is ignored when upstream fails with 500', async (t) => {
  isolate(t, { NYSDOT_511_USERNAME: 'u', NYSDOT_511_PASSWORD: 'p' });
  t.mock.method(fsp, 'readFile', async () => JSON.stringify({ events: [] }));
  let fetchCalls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    fetchCalls++;
    return new Response('err', { status: 500 });
  });

  const request = install(nysdot511Proxy());
  const res = await request('/');
  assert.equal(res.status, 502);
  assert.deepEqual(json(res), {
    error: 'nysdot511 fetch failed and no cache available',
  });
  assert.equal(fetchCalls, 1);
});

test('M6: malformed disk cache {"at":1} is ignored when upstream fails with 500', async (t) => {
  isolate(t, { NYSDOT_511_USERNAME: 'u', NYSDOT_511_PASSWORD: 'p' });
  t.mock.method(fsp, 'readFile', async () => JSON.stringify({ at: 1 }));
  let fetchCalls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    fetchCalls++;
    return new Response('err', { status: 500 });
  });

  const request = install(nysdot511Proxy());
  const res = await request('/');
  assert.equal(res.status, 502);
  assert.deepEqual(json(res), {
    error: 'nysdot511 fetch failed and no cache available',
  });
  assert.equal(fetchCalls, 1);
});

test('M7: GET /api/nysdot511/status reports stale false right after fetch and stale true at 300000 ms', async (t) => {
  isolate(t, { NYSDOT_511_USERNAME: 'u', NYSDOT_511_PASSWORD: 'p' });
  const baseNow = 1_700_000_000_000;
  let now = baseNow;
  t.mock.method(Date, 'now', () => now);
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json([rawEvent({ 'event-id': 'M7-1' })]),
  );

  const request = install(nysdot511Proxy());
  const dataRes = await request('/');
  assert.equal(dataRes.status, 200);

  const freshStatus = await request('/status');
  assert.equal(freshStatus.status, 200);
  assert.equal(json(freshStatus).stale, false);

  now = baseNow + 300_000;
  const expiredStatus = await request('/status');
  assert.equal(expiredStatus.status, 200);
  assert.equal(json(expiredStatus).stale, true);
});

test('M8: normalizeNysdotEvent accepts numeric strings for latitude and longitude', () => {
  const normalized = normalizeNysdotEvent(
    rawEvent({
      locations: [
        {
          'route-designator': 'I-87',
          'link-direction': 'Northbound',
          'primary-location': {
            'geo-location': { latitude: '42.65', longitude: '-73.75' },
          },
        },
      ],
    }),
  );
  assert.ok(normalized);
  assert.equal(normalized.lat, 42.65);
  assert.equal(normalized.lon, -73.75);
});

test('M9: failure backoff expires at exactly 300000 ms and contacts upstream again', async (t) => {
  isolate(t, { NYSDOT_511_USERNAME: 'u', NYSDOT_511_PASSWORD: 'p' });
  const baseNow = 1_700_000_000_000;
  let now = baseNow;
  t.mock.method(Date, 'now', () => now);

  let fetchCalls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    fetchCalls++;
    return new Response('err', { status: 500 });
  });

  const request = install(nysdot511Proxy());
  assert.equal((await request('/')).status, 502);
  assert.equal(fetchCalls, 1);

  now = baseNow + 300_000;
  assert.equal((await request('/')).status, 502);
  assert.equal(fetchCalls, 2);
});

test('M10: cached snapshot expires at exactly 300000 ms and refreshes from upstream', async (t) => {
  isolate(t, { NYSDOT_511_USERNAME: 'u', NYSDOT_511_PASSWORD: 'p' });
  const baseNow = 1_700_000_000_000;
  let now = baseNow;
  t.mock.method(Date, 'now', () => now);

  let fetchCalls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    fetchCalls++;
    return Response.json([rawEvent({ 'event-id': `M10-${fetchCalls}` })]);
  });

  const request = install(nysdot511Proxy());
  assert.equal((await request('/')).status, 200);
  assert.equal(fetchCalls, 1);

  now = baseNow + 300_000;
  const refreshed = await request('/');
  assert.equal(refreshed.status, 200);
  assert.equal(fetchCalls, 2);
  assert.deepEqual(
    json(refreshed).events.map((e) => e.id),
    ['M10-2'],
  );
});

test('M1: cached response keeps original fetchedAt at T + 60000 inside the 5-minute window', async (t) => {
  isolate(t, { NYSDOT_511_USERNAME: 'u', NYSDOT_511_PASSWORD: 'p' });
  const baseNow = 1_700_000_000_000;
  let now = baseNow;
  t.mock.method(Date, 'now', () => now);

  let fetchCalls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    fetchCalls++;
    return Response.json([rawEvent({ 'event-id': 'M1-1' })]);
  });

  const request = install(nysdot511Proxy());
  const r1 = await request('/');
  assert.equal(r1.status, 200);
  const b1 = json(r1);
  assert.equal(b1.fetchedAt, baseNow);

  now = baseNow + 60_000;
  const r2 = await request('/');
  assert.equal(r2.status, 200);
  const b2 = json(r2);
  assert.equal(b2.fetchedAt, b1.fetchedAt);
  assert.notEqual(b2.fetchedAt, baseNow + 60_000);
  assert.equal(fetchCalls, 1);
});

test('M2: upstream 403 with no cache returns 502 auth_failed', async (t) => {
  isolate(t, { NYSDOT_511_USERNAME: 'u', NYSDOT_511_PASSWORD: 'p' });
  t.mock.method(
    globalThis,
    'fetch',
    async () => new Response('', { status: 403 }),
  );

  const request = install(nysdot511Proxy());
  const res = await request('/');
  assert.equal(res.status, 502);
  assert.deepEqual(json(res), { error: 'auth_failed' });
});

test('Status: /api/nysdot511/status reports count and lastFetch matching the last successful fetch', async (t) => {
  isolate(t, { NYSDOT_511_USERNAME: 'u', NYSDOT_511_PASSWORD: 'p' });
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json([
      rawEvent({ 'event-id': 'S-1' }),
      rawEvent({ 'event-id': 'S-2' }),
    ]),
  );

  const request = install(nysdot511Proxy());
  const dataRes = await request('/');
  assert.equal(dataRes.status, 200);
  const dataBody = json(dataRes);

  const statusRes = await request('/status');
  assert.equal(statusRes.status, 200);
  const statusBody = json(statusRes);
  assert.equal(statusBody.count, 2);
  assert.equal(statusBody.lastFetch, dataBody.fetchedAt);
});

test('Null start: isActiveDisruption returns false when startTime and endTime are null', () => {
  const now = 1_700_000_000_000;
  assert.equal(
    isActiveDisruption(
      {
        category: 'Incident',
        laneImpact: 'Lane closed',
        startTime: null,
        endTime: null,
      },
      now,
    ),
    false,
  );
});

test('End boundary: isActiveDisruption returns false when endTime === now and true when endTime === now + 1', () => {
  const now = 1_700_000_000_000;
  const base = {
    category: 'Incident',
    laneImpact: 'Lane closed',
    startTime: now - 60_000,
  };
  assert.equal(isActiveDisruption({ ...base, endTime: now }, now), false);
  assert.equal(isActiveDisruption({ ...base, endTime: now + 1 }, now), true);
});

test('Numeric time: normalizeNysdotEvent parses numeric-string details.start-time into epoch ms', () => {
  const normalized = normalizeNysdotEvent({
    'event-id': 'NT-1',
    headline: { category: 'Incident', code: 'INC' },
    details: {
      'start-time': '1764410400000',
      'end-time': null,
      lanes: { 'lanes-affected': 1, 'lanes-impact-type': 'Lane closed' },
    },
    locations: [
      {
        'route-designator': 'I-87',
        'link-direction': 'Northbound',
        'primary-location': {
          'geo-location': { latitude: 42.65, longitude: -73.75 },
        },
      },
    ],
  });
  assert.ok(normalized);
  assert.equal(normalized.startTime, 1764410400000);
});

test('Start boundary: isActiveDisruption returns true when startTime === now and endTime is null', () => {
  const now = 1_700_000_000_000;
  assert.equal(
    isActiveDisruption(
      {
        category: 'Incident',
        laneImpact: 'Shoulder work',
        startTime: now,
        endTime: null,
      },
      now,
    ),
    true,
  );
});

test('Open-ended: isActiveDisruption returns true when startTime is 1h ago and endTime is null', () => {
  const now = 1_700_000_000_000;
  assert.equal(
    isActiveDisruption(
      {
        category: 'Incident',
        laneImpact: 'Shoulder work',
        startTime: now - 3_600_000,
        endTime: null,
      },
      now,
    ),
    true,
  );
});

test('Closure case: isActiveDisruption matches laneImpact closure case-insensitively', () => {
  const now = 1_700_000_000_000;
  const base = {
    category: 'Construction',
    startTime: now - 60_000,
    endTime: now + 60_000,
  };
  assert.equal(
    isActiveDisruption({ ...base, laneImpact: 'LANES CLOSED' }, now),
    true,
  );
  assert.equal(
    isActiveDisruption({ ...base, laneImpact: 'Lane Closure' }, now),
    true,
  );
});

// Shape observed on the live feed on 2026-11-29: `details` is an array, the
// locations sit inside `details[0]`, times are `{ time: <epoch ms> }` objects,
// categories are lowercase and lanes report `total-affected`.
function liveShapeEvent(overrides = {}) {
  const now = Date.now();
  return {
    'event-id': 'NYSDOT-1',
    headline: { category: 'closure', code: 'closed' },
    description: 'I-87 northbound: road closed.',
    priority: 2,
    'update-time': { time: now - 20_000, timeZoneId: 'America/New_York' },
    details: [
      {
        'start-time': { time: now - 60_000, timeZoneId: 'America/New_York' },
        'end-time': { time: now + 600_000, timeZoneId: 'America/New_York' },
        'update-time': { time: now - 30_000, timeZoneId: 'America/New_York' },
        lanes: [
          {
            'lanes-impact-type': 'CLOSED',
            'total-affected': 2,
            'total-original': 2,
          },
        ],
        locations: [
          {
            'route-designator': 'I-87',
            'link-direction': 'NORTHBOUND',
            'primary-location': {
              'geo-location': {
                'location-type': 'GeoLocation',
                latitude: 42.949623,
                longitude: -78.78259,
              },
            },
          },
        ],
      },
    ],
    geometry: { type: 'Point', coordinates: [-78.78259, 42.949623] },
    counties: ['Erie'],
    ...overrides,
  };
}

test('Live shape: normalizeNysdotEvent reads details[0] locations, lanes and {time} objects', () => {
  const raw = liveShapeEvent();
  const detail = raw.details[0];
  assert.deepEqual(normalizeNysdotEvent(raw), {
    id: 'NYSDOT-1',
    category: 'Closure',
    code: 'closed',
    priority: 2,
    description: 'I-87 northbound: road closed.',
    lat: 42.949623,
    lon: -78.78259,
    road: 'I-87',
    direction: 'NORTHBOUND',
    lanesAffected: 2,
    laneImpact: 'CLOSED',
    counties: ['Erie'],
    startTime: detail['start-time'].time,
    endTime: detail['end-time'].time,
    updateTime: detail['update-time'].time,
  });
});

test('Live shape: normalizeNysdotEvent falls back to the GeoJSON point when the location has no coordinates', () => {
  const raw = liveShapeEvent();
  delete raw.details[0].locations[0]['primary-location'];
  const normalized = normalizeNysdotEvent(raw);
  assert.equal(normalized.lat, 42.949623);
  assert.equal(normalized.lon, -78.78259);

  delete raw.geometry;
  assert.equal(normalizeNysdotEvent(raw), null);
});

test('Live shape: lowercase incident and closure categories count as disruptions', () => {
  const now = 1_800_000_000_000;
  const base = { startTime: now - 1, endTime: null, laneImpact: null };
  assert.equal(
    isActiveDisruption({ ...base, category: 'incident' }, now),
    true,
  );
  assert.equal(isActiveDisruption({ ...base, category: 'closure' }, now), true);
  assert.equal(
    isActiveDisruption({ ...base, category: 'roadwork' }, now),
    false,
  );
});

test('Live shape: GET /api/nysdot511 serves active live-shape events and drops ended and non-disruption ones', async (t) => {
  isolate(t, { NYSDOT_511_USERNAME: 'u', NYSDOT_511_PASSWORD: 'p' });
  const now = Date.now();
  const ended = liveShapeEvent({ 'event-id': 'ENDED' });
  ended.details[0]['end-time'] = { time: now - 1_000 };
  const conditions = liveShapeEvent({
    'event-id': 'COND',
    headline: { category: 'nysdot-road-conditions', code: 'wet' },
  });
  delete conditions.details[0].lanes;
  const roadworkClosed = liveShapeEvent({
    'event-id': 'RW',
    headline: { category: 'roadwork', code: 'lane-closed' },
  });
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json([
      liveShapeEvent({
        'event-id': 'INC',
        headline: { category: 'incident', code: 'crash' },
      }),
      ended,
      conditions,
      roadworkClosed,
    ]),
  );

  const res = await install(nysdot511Proxy())('/');
  assert.equal(res.status, 200);
  assert.deepEqual(
    json(res).events.map((e) => [e.id, e.category]),
    [
      ['INC', 'Incident'],
      ['RW', 'Roadwork'],
    ],
  );
});
