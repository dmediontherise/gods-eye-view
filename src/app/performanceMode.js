/**
 * Renderer quality settings.
 *
 * Performance mode trades visual polish for smoother camera movement on
 * integrated GPUs: it disables 4x MSAA and the preserved drawing buffer.
 * Camera collision against the 3D tiles stays on. The preserved buffer is only needed
 * for voice viewport screenshots, which skip black frames when it is off.
 *
 * URL controls: `?perf=1` enables and remembers it, `?perf=0` clears it,
 * `?fps=1` shows Cesium's frames-per-second counter for that visit.
 */
export const PERFORMANCE_MODE_STORAGE_KEY = 'gev.performanceMode';

function safely(action) {
  try {
    return action();
  } catch {
    return null;
  }
}

export function resolveRenderSettings({ search = '', storage } = {}) {
  const params = new URLSearchParams(search);
  const perf = params.get('perf');
  let performanceMode;
  if (perf === '1') {
    performanceMode = true;
    safely(() => storage?.setItem(PERFORMANCE_MODE_STORAGE_KEY, '1'));
  } else if (perf === '0') {
    performanceMode = false;
    safely(() => storage?.removeItem(PERFORMANCE_MODE_STORAGE_KEY));
  } else {
    performanceMode =
      safely(() => storage?.getItem(PERFORMANCE_MODE_STORAGE_KEY)) === '1';
  }
  return {
    performanceMode,
    showFps: params.get('fps') === '1',
    msaaSamples: performanceMode ? 1 : 4,
    preserveDrawingBuffer: !performanceMode,
  };
}

/** Read the settings from the current page; safe outside a browser. */
export function currentRenderSettings() {
  const location = globalThis.window?.location;
  const storage = safely(() => globalThis.window?.localStorage);
  return resolveRenderSettings({
    search: location?.search ?? '',
    storage: storage ?? undefined,
  });
}
