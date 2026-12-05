/**
 * HLS relay for CCTV cameras whose only feed is a live playlist.
 *
 * A browser cannot be pointed at the upstream playlist directly: segments are
 * relative to the camera host, the host sends no CORS headers, and the relay
 * must not become an open proxy. So the playlist is fetched server-side and
 * rewritten so every URI (variant playlists, segments, keys) comes back through
 * `/api/cctv/media/:id/r/:ref`, where `ref` is the absolute upstream URL.
 *
 * The only trusted input is the camera's REGISTERED url. A `ref` is honoured
 * only if it is https, on exactly the registered origin, under one of the
 * registered stream path prefixes, and carries no credentials. Anything else is
 * refused, so a crafted ref can never steer the relay to another host.
 *
 * @module cctv/hls
 */
import { fetchWithinHost } from './media.js';

/** Path prefixes a relayed HLS URL may live under (Wowza `live`, MD `rtplive`). */
export const HLS_ALLOWED_PATH_PREFIXES = Object.freeze(['/live/', '/rtplive/']);
/** Largest playlist the relay will read and rewrite. */
export const HLS_MAX_PLAYLIST_BYTES = 256 * 1024;
/** Per-request upstream deadline (playlists and segments). */
export const HLS_FETCH_TIMEOUT_MS = 15 * 1000;
/** Largest single segment relayed (live segments are well under 2 MB). */
export const HLS_MAX_SEGMENT_BYTES = 16 * 1024 * 1024;
const HLS_USER_AGENT = 'gods-eye-view-cctv-proxy/1.0';

/** URL-safe base64 of an absolute upstream URL. */
export function encodeHlsRef(absoluteUrl) {
  return Buffer.from(String(absoluteUrl), 'utf8').toString('base64url');
}

/** Inverse of {@link encodeHlsRef}; null when malformed. */
export function decodeHlsRef(ref) {
  if (typeof ref !== 'string' || !/^[A-Za-z0-9_-]{1,2048}$/.test(ref))
    return null;
  try {
    return Buffer.from(ref, 'base64url').toString('utf8');
  } catch {
    return null;
  }
}

/**
 * Decide whether `candidate` may be fetched on behalf of a camera.
 *
 * @param {string} registeredUrl - The camera's registered playlist URL.
 * @param {string} candidate - Absolute URL a client asked the relay to fetch.
 * @returns {?URL} The parsed URL when allowed, else null.
 */
export function allowedHlsUrl(registeredUrl, candidate) {
  let registered;
  let target;
  try {
    registered = new URL(registeredUrl);
    target = new URL(candidate);
  } catch {
    return null;
  }
  if (registered.protocol !== 'https:' || target.protocol !== 'https:')
    return null;
  if (target.origin !== registered.origin) return null;
  if (target.username || target.password) return null;
  if (!HLS_ALLOWED_PATH_PREFIXES.some((p) => target.pathname.startsWith(p)))
    return null;
  return target;
}

/**
 * Rewrite a playlist so every URI routes back through the relay.
 *
 * @param {string} text - Upstream playlist body.
 * @param {string} baseUrl - Absolute URL the playlist was fetched from.
 * @param {string} cameraId - Registered camera id.
 * @param {(abs: string) => boolean} isAllowed - Origin/path policy.
 * @returns {string} Rewritten playlist; URIs the policy refuses are dropped.
 */
export function rewriteHlsPlaylist(text, baseUrl, cameraId, isAllowed) {
  const relay = (raw) => {
    let abs;
    try {
      abs = new URL(raw, baseUrl).toString();
    } catch {
      return null;
    }
    if (!isAllowed(abs)) return null;
    return `/api/cctv/media/${encodeURIComponent(cameraId)}/r/${encodeHlsRef(abs)}`;
  };
  const out = [];
  for (const line of String(text).split(/\r?\n/)) {
    if (!line.trim()) {
      out.push(line);
    } else if (line.startsWith('#')) {
      // Tags such as EXT-X-KEY / EXT-X-MAP / EXT-X-MEDIA carry URI="...".
      out.push(
        line.replace(/URI="([^"]*)"/g, (whole, uri) => {
          const mapped = relay(uri);
          return mapped ? `URI="${mapped}"` : 'URI=""';
        }),
      );
    } else {
      const mapped = relay(line.trim());
      if (mapped) out.push(mapped);
    }
  }
  return out.join('\n');
}

/**
 * Fetch one allowed upstream HLS resource.
 *
 * @param {string} url - Already policy-checked absolute URL.
 * @param {object} [opts]
 * @param {AbortSignal} [opts.signal] - Cancels with the viewer.
 * @param {typeof fetch} [opts.fetchImpl]
 * @returns {Promise<Response|null>} Upstream response, or null on a refused redirect.
 */
export async function fetchHlsResource(
  url,
  { signal, fetchImpl = fetch } = {},
) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), HLS_FETCH_TIMEOUT_MS);
  const onAbort = () => controller.abort();
  if (signal?.aborted) controller.abort();
  else signal?.addEventListener?.('abort', onAbort);
  try {
    return await fetchWithinHost(
      url,
      {
        headers: { 'User-Agent': HLS_USER_AGENT },
        signal: controller.signal,
      },
      fetchImpl,
    );
  } finally {
    clearTimeout(timeoutId);
    signal?.removeEventListener?.('abort', onAbort);
  }
}

/** True when a response/url is a playlist rather than a media segment. */
export function looksLikePlaylist(contentType, pathname) {
  return /mpegurl/i.test(contentType || '') || /\.m3u8$/i.test(pathname || '');
}
