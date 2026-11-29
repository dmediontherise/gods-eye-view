/** Construct the NYSDOT 511 live disruptions source without starting acquisition. */
export function createNysdot511Source({
  fetchImpl = (...args) => globalThis.fetch(...args),
} = {}) {
  return {
    async getSnapshot({ signal } = {}) {
      signal?.throwIfAborted();
      const response = await fetchImpl('/api/nysdot511', {
        signal,
        cache: 'no-store',
      });
      let payload;
      try {
        payload = await response.json();
      } catch {
        /* status below remains authoritative */
      }
      signal?.throwIfAborted();
      if (!response.ok) {
        if (response.status === 503 && payload?.error === 'no_key') {
          return { keyRequired: true };
        }
        throw new Error(`NYSDOT 511 HTTP ${response.status}`);
      }
      if (!Array.isArray(payload?.events)) {
        throw new Error('Malformed NYSDOT 511 snapshot');
      }
      return payload;
    },
  };
}
