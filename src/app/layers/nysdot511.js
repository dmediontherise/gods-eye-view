import { createNysdot511Layer } from '../../layers/nysdot511/index.js';
import { overlayHost } from './overlayHost.js';

/** Wire NYSDOT 511 disruptions to the application overlay host. */
export function createApplicationNysdot511(options) {
  return createNysdot511Layer({ overlayHost, ...options });
}
