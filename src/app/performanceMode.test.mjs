import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PERFORMANCE_MODE_STORAGE_KEY,
  resolveRenderSettings,
} from './performanceMode.js';

function memoryStorage(initial = {}) {
  const values = new Map(Object.entries(initial));
  return {
    getItem: (key) => (values.has(key) ? values.get(key) : null),
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: (key) => values.delete(key),
    values,
  };
}

test('default keeps the full-quality renderer settings', () => {
  assert.deepEqual(resolveRenderSettings({ search: '', storage: memoryStorage() }), {
    performanceMode: false,
    showFps: false,
    msaaSamples: 4,
    preserveDrawingBuffer: true,
  });
});

test('?perf=1 enables performance mode and remembers it', () => {
  const storage = memoryStorage();
  const settings = resolveRenderSettings({ search: '?perf=1', storage });
  assert.equal(settings.performanceMode, true);
  assert.equal(settings.msaaSamples, 1);
  assert.equal(settings.preserveDrawingBuffer, false);
  assert.equal(storage.getItem(PERFORMANCE_MODE_STORAGE_KEY), '1');
  // A later visit without the parameter keeps the remembered choice.
  assert.equal(resolveRenderSettings({ search: '', storage }).performanceMode, true);
});

test('?perf=0 turns a remembered performance mode back off', () => {
  const storage = memoryStorage({ [PERFORMANCE_MODE_STORAGE_KEY]: '1' });
  const settings = resolveRenderSettings({ search: '?perf=0', storage });
  assert.equal(settings.performanceMode, false);
  assert.equal(settings.msaaSamples, 4);
  assert.equal(storage.getItem(PERFORMANCE_MODE_STORAGE_KEY), null);
});

test('?fps=1 shows the frame counter without changing quality', () => {
  const settings = resolveRenderSettings({ search: '?fps=1', storage: memoryStorage() });
  assert.equal(settings.showFps, true);
  assert.equal(settings.performanceMode, false);
});

test('unavailable storage still honors the URL', () => {
  const throwing = {
    getItem() { throw new Error('blocked'); },
    setItem() { throw new Error('blocked'); },
    removeItem() { throw new Error('blocked'); },
  };
  assert.equal(resolveRenderSettings({ search: '?perf=1', storage: throwing }).performanceMode, true);
  assert.equal(resolveRenderSettings({ search: '', storage: undefined }).performanceMode, false);
});
