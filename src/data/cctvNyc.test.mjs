import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  normalizeNycImageUrl,
  nycCameraToSource,
} from '../../server/providers/cctv/sources.js';
import { NYC_IMAGE_ORIGIN } from '../../server/providers/cctv/constants.js';

const ID = '1b3248f9-f26e-4f36-943f-b7a7731595fb';
const row = {
  id: ID,
  name: 'QBB @ Crescent St',
  latitude: 40.750889,
  longitude: -73.940613,
  area: 'Queens',
  isOnline: 'true',
  imageUrl: `${NYC_IMAGE_ORIGIN}${ID}/image`,
};

test('nycCameraToSource maps a live row to an image source', () => {
  const s = nycCameraToSource(row);
  assert.equal(s.id, `nyc-${ID}`);
  assert.equal(s.cityId, 'new-york');
  assert.equal(s.feedType, 'image');
  assert.equal(s.snapshotUrl, row.imageUrl);
  assert.equal(s.headingConfidence, 'low');
});

test('nycCameraToSource drops offline, out-of-area and off-origin rows', () => {
  assert.equal(nycCameraToSource({ ...row, isOnline: 'false' }), null);
  assert.equal(nycCameraToSource({ ...row, latitude: 51.5 }), null);
  assert.equal(
    nycCameraToSource({ ...row, imageUrl: 'https://evil.example/x.jpg' }),
    null,
  );
  assert.equal(nycCameraToSource({ ...row, id: '../x' }), null);
});

test('normalizeNycImageUrl upgrades http and pins the origin', () => {
  assert.equal(
    normalizeNycImageUrl(row.imageUrl.replace('https', 'http')),
    row.imageUrl,
  );
  assert.equal(normalizeNycImageUrl('https://webcams.nyctmc.org.evil/x'), null);
});

import {
  michiganCameraToSource,
  normalizeMichiganImageUrl,
} from '../../server/providers/cctv/sources.js';

const miRow = {
  route: '11 Mile',
  county:
    'Wayne County <a href="/MiDrive/map?cameras=true&lat=42.491304&lon=-83.04479&zoom=15&id=1129" target="_blank">Go to</a>',
  location: ' @ Mound NB',
  image:
    '<img class="x" src="https://micamerasimages.net/thumbs/semtoc_cam_253.flv.jpg?item=1" height="170">',
};

test('michiganCameraToSource reads position and id from the map link', () => {
  const s = michiganCameraToSource(miRow);
  assert.equal(s.id, 'mi-1129');
  assert.equal(s.lat, 42.491304);
  assert.equal(s.lon, -83.04479);
  assert.equal(s.name, '11 Mile @ Mound NB');
  assert.equal(
    s.snapshotUrl,
    'https://micamerasimages.net/semtoc_cam_253.jpg?item=1',
  );
  assert.equal(s.provider, 'MDOT MiDrive (Wayne County)');
});

test('michigan pack refuses off-origin frames and out-of-state rows', () => {
  assert.equal(
    michiganCameraToSource({
      ...miRow,
      image: '<img src="https://mdotjboss.state.mi.us/x.jpg">',
    }),
    null,
  );
  assert.equal(
    michiganCameraToSource({
      ...miRow,
      county: miRow.county.replace('42.49', '30.49'),
    }),
    null,
  );
  assert.equal(normalizeMichiganImageUrl('<img alt="no src">'), null);
});
