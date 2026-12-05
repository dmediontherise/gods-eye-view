import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  allowedHlsUrl,
  decodeHlsRef,
  encodeHlsRef,
  rewriteHlsPlaylist,
} from '../../server/providers/cctv/hls.js';
import {
  delawareCameraToSource,
  marylandCameraToSource,
} from '../../server/providers/cctv/sources.js';

const REG =
  'https://strmr5.sha.maryland.gov/rtplive/abc123def456/playlist.m3u8';

test('allowedHlsUrl pins origin, scheme and path prefix', () => {
  const ok = 'https://strmr5.sha.maryland.gov/rtplive/abc123def456/seg1.ts';
  assert.ok(allowedHlsUrl(REG, ok));
  assert.equal(allowedHlsUrl(REG, 'https://evil.example/rtplive/x.ts'), null);
  assert.equal(
    allowedHlsUrl(REG, 'http://strmr5.sha.maryland.gov/rtplive/x.ts'),
    null,
  );
  assert.equal(
    allowedHlsUrl(REG, 'https://strmr5.sha.maryland.gov/admin/x.ts'),
    null,
  );
  assert.equal(
    allowedHlsUrl(REG, 'https://u:p@strmr5.sha.maryland.gov/rtplive/x.ts'),
    null,
  );
  assert.equal(allowedHlsUrl(REG, 'not a url'), null);
});

test('encode/decode ref round-trips and rejects junk', () => {
  const u = 'https://h.example/live/a b.ts?x=1';
  assert.equal(decodeHlsRef(encodeHlsRef(u)), u);
  assert.equal(decodeHlsRef('../etc/passwd'), null);
  assert.equal(decodeHlsRef(undefined), null);
});

test('rewriteHlsPlaylist routes URIs through the relay and drops off-origin', () => {
  const base = REG;
  const text = [
    '#EXTM3U',
    '#EXT-X-STREAM-INF:BANDWIDTH=1',
    'chunklist_w1.m3u8',
    '#EXT-X-KEY:METHOD=AES-128,URI="key.bin"',
    'https://evil.example/live/seg.ts',
  ].join('\n');
  const out = rewriteHlsPlaylist(text, base, 'md-abc', (abs) =>
    Boolean(allowedHlsUrl(REG, abs)),
  );
  assert.match(out, /^\/api\/cctv\/media\/md-abc\/r\/[A-Za-z0-9_-]+$/m);
  assert.doesNotMatch(out, /evil\.example/);
  const ref = out.split('\n')[2].split('/r/')[1];
  assert.equal(
    decodeHlsRef(ref),
    'https://strmr5.sha.maryland.gov/rtplive/abc123def456/chunklist_w1.m3u8',
  );
});

test('marylandCameraToSource builds a pinned HLS source', () => {
  const s = marylandCameraToSource({
    id: '7a00a1dc01250075004d823633235daa',
    name: 'I-270 & Old Hundred Rd',
    cctvIp: 'strmr5.sha.maryland.gov',
    commMode: 'ONLINE',
    opStatus: 'OK',
    lat: 39.2773,
    lon: -77.3236,
  });
  assert.equal(s.feedType, 'hls');
  assert.equal(
    s.url,
    'https://strmr5.sha.maryland.gov/rtplive/7a00a1dc01250075004d823633235daa/playlist.m3u8',
  );
  assert.equal(
    marylandCameraToSource({
      id: '7a00a1dc01250075004d823633235daa',
      cctvIp: 'evil.example',
      commMode: 'ONLINE',
      opStatus: 'OK',
      lat: 39.2,
      lon: -77.3,
    }),
    null,
  );
});

test('delawareCameraToSource accepts only active cameras on the DelDOT origin', () => {
  const row = {
    id: 'KCAM001',
    title: 'DE 1 @ MILFORD NECK ROAD',
    county: 'Kent',
    lat: 38.99,
    lon: -75.45,
    enabled: true,
    status: 'Active',
    urls: {
      m3u8s: 'https://video.deldot.gov:443/live/KCAM001.stream/playlist.m3u8',
    },
  };
  const s = delawareCameraToSource(row);
  assert.equal(s.id, 'de-KCAM001');
  assert.equal(s.feedType, 'hls');
  assert.equal(delawareCameraToSource({ ...row, status: 'Unavailable' }), null);
  assert.equal(
    delawareCameraToSource({
      ...row,
      urls: { m3u8s: 'https://evil.example/live/x/playlist.m3u8' },
    }),
    null,
  );
});
