import test from 'node:test';
import assert from 'node:assert/strict';
import { LocationNavigation } from './locationNavigation.js';

function navigation(onLocationFound) {
  return new LocationNavigation({
    viewer: {},
    services: { OrbitController: class {} },
    elements: {},
    navigation: {},
    readCockpit: () => null,
    onLocationFound,
    operations: {
      _setActiveLocation() {},
      _collapsePOIRow() {},
      _updateLocationMiniStatus() {},
      _showToast() {},
    },
  });
}

const found = { type: 'found' };
const state = { query: 'katy tx', destination: { label: 'Katy, Texas' } };

test('a found place tells the shell, once, with the destination', () => {
  const seen = [];
  navigation((destination) => seen.push(destination))._handleLocationSearchState(
    state,
    found,
  );
  assert.deepEqual(seen, [{ label: 'Katy, Texas' }]);
});

test('only a found place triggers the local-feeds hook', () => {
  let calls = 0;
  const owner = navigation(() => calls++);
  owner._handleLocationSearchState(state, { type: 'missing' });
  owner._handleLocationSearchState(state, { type: 'failed' });
  owner._handleLocationSearchState(state, { type: 'started', generation: 1 });
  assert.equal(calls, 0);
});

test('a throwing hook never breaks the search result', (t) => {
  t.mock.method(console, 'warn', () => {});
  const owner = navigation(() => {
    throw new Error('layer down');
  });
  assert.doesNotThrow(() => owner._handleLocationSearchState(state, found));
  assert.equal(owner._searchedLocationLabel, 'Katy, Texas');
});

test('search works with no hook wired at all', () => {
  assert.doesNotThrow(() =>
    navigation(undefined)._handleLocationSearchState(state, found),
  );
});
