/**
 * Where the Wi-Fi diagnostics saturation bytes come from.
 *
 * Preferred: an external Worker (see `workers/speedtest-stream/`), so a run
 * does not spend the app server's metered egress. The server hands out the
 * Worker URL plus a 60-second token from `/api/speedtest/stream-token`;
 * neither is baked into this bundle. When no Worker is configured (404), the
 * request fails, or it times out, the same-origin `/api/speedtest/stream`
 * fallback is used exactly as before.
 */

const FALLBACK_PATH = "/api/speedtest/stream";
const TOKEN_TIMEOUT_MS = 3_000;

export interface SaturationStreamTarget {
  /** URL for one stream open; called again on every reopen. */
  urlForOpen: () => string;
  /** True when the bytes come from the external Worker. */
  external: boolean;
}

function fallbackTarget(): SaturationStreamTarget {
  return {
    // A fresh cache-buster per open, as the same-origin path always had.
    urlForOpen: () => `${FALLBACK_PATH}?cb=${Date.now()}`,
    external: false,
  };
}

export async function resolveSaturationStreamTarget(
  signal?: AbortSignal,
  fetchFn: typeof fetch = fetch,
): Promise<SaturationStreamTarget> {
  const timeout = new AbortController();
  const timer = globalThis.setTimeout(() => timeout.abort(), TOKEN_TIMEOUT_MS);
  const onAbort = (): void => timeout.abort();
  signal?.addEventListener("abort", onAbort);
  try {
    const response = await fetchFn("/api/speedtest/stream-token", {
      cache: "no-store",
      signal: timeout.signal,
    });
    if (!response.ok) return fallbackTarget();
    const body = (await response.json()) as { url?: unknown; token?: unknown };
    if (typeof body.url !== "string" || typeof body.token !== "string") {
      return fallbackTarget();
    }
    const url = new URL(body.url);
    url.searchParams.set("token", body.token);
    const workerUrl = url.toString();
    return { urlForOpen: () => workerUrl, external: true };
  } catch {
    return fallbackTarget();
  } finally {
    globalThis.clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}
