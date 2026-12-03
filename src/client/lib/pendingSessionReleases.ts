/**
 * Bookkeeping for rig seats that a cancelled launch left behind.
 *
 * A launch reserves a CloudMatch session as soon as POST /v2/session answers,
 * and GeForce NOW counts that session — queued (status 1), ready (2) or
 * streaming (3) — against the account's concurrent-session limit. Cancelling
 * the launch while that POST is still in flight used to leave the seat alive
 * with nobody holding its id: the cancel path had already run, found no
 * session to stop, and returned. The visitor's *next* launch was then refused
 * with 3237093643 (statusCode 11), surfaced as
 * 「セッションの上限に達しました。すでに別のセッションが実行中の可能性があります。」.
 *
 * A DELETE that fails (edge 4xx/5xx, lost ownership cookie, offline) has the
 * same effect, so releases are kept in `sessionStorage` until they actually
 * succeed and retried at the next launch opportunity. sessionStorage (not
 * localStorage) is deliberate: a seat belongs to the tab that created it, and
 * it must not survive far beyond a reload of that tab.
 */

export interface PendingSessionRelease {
  sessionId: string;
  streamingBaseUrl?: string;
  serverIp?: string;
  zone?: string;
  clientId?: string;
  deviceId?: string;
  /** How many stop attempts already failed. */
  attempts: number;
}

type StorageLike = Pick<Storage, "getItem" | "setItem" | "removeItem">;

const STORAGE_KEY = "opennow.web.pendingSessionReleases";
/** Enough retries to survive a transient upstream hiccup, not a dead seat. */
export const PENDING_SESSION_RELEASE_MAX_ATTEMPTS = 3;
/** Bounded so a pathological run cannot grow the tab's storage without end. */
export const PENDING_SESSION_RELEASE_MAX_ENTRIES = 8;

function resolveStorage(storage?: StorageLike | null): StorageLike | null {
  if (storage !== undefined) return storage;
  try {
    return typeof window === "undefined" ? null : window.sessionStorage;
  } catch {
    // Storage can throw when disabled by the browser; retrying later in the
    // same page still works, so treat it as "nothing remembered".
    return null;
  }
}

function toOptionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function sanitizeEntry(raw: unknown): PendingSessionRelease | null {
  if (!raw || typeof raw !== "object") return null;
  const candidate = raw as Record<string, unknown>;
  const sessionId = toOptionalString(candidate.sessionId);
  if (!sessionId) return null;
  const attempts = typeof candidate.attempts === "number" && Number.isFinite(candidate.attempts)
    ? Math.max(0, Math.floor(candidate.attempts))
    : 0;
  return {
    sessionId,
    streamingBaseUrl: toOptionalString(candidate.streamingBaseUrl),
    serverIp: toOptionalString(candidate.serverIp),
    zone: toOptionalString(candidate.zone),
    clientId: toOptionalString(candidate.clientId),
    deviceId: toOptionalString(candidate.deviceId),
    attempts,
  };
}

export function loadPendingSessionReleases(storage?: StorageLike | null): PendingSessionRelease[] {
  const target = resolveStorage(storage);
  if (!target) return [];
  try {
    const raw = target.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const entries: PendingSessionRelease[] = [];
    for (const item of parsed) {
      const entry = sanitizeEntry(item);
      if (entry && !entries.some((existing) => existing.sessionId === entry.sessionId)) {
        entries.push(entry);
      }
    }
    return entries.slice(-PENDING_SESSION_RELEASE_MAX_ENTRIES);
  } catch {
    return [];
  }
}

export function savePendingSessionReleases(
  entries: PendingSessionRelease[],
  storage?: StorageLike | null,
): void {
  const target = resolveStorage(storage);
  if (!target) return;
  try {
    if (entries.length === 0) {
      target.removeItem(STORAGE_KEY);
      return;
    }
    target.setItem(STORAGE_KEY, JSON.stringify(entries.slice(-PENDING_SESSION_RELEASE_MAX_ENTRIES)));
  } catch {
    // Quota/unavailable storage must never break a launch or a cancel.
  }
}

/**
 * Adds (or refreshes) a seat awaiting release. Re-enqueuing an id we already
 * track keeps its attempt count — only a real stop attempt increments it — but
 * picks up fresher routing data from the newer record.
 */
export function enqueuePendingSessionRelease(
  entries: PendingSessionRelease[],
  target: Omit<PendingSessionRelease, "attempts"> & { attempts?: number },
): PendingSessionRelease[] {
  if (!target.sessionId) return entries;
  const previous = entries.find((entry) => entry.sessionId === target.sessionId);
  const next: PendingSessionRelease = {
    ...target,
    attempts: target.attempts ?? previous?.attempts ?? 0,
  };
  const withoutTarget = entries.filter((entry) => entry.sessionId !== target.sessionId);
  return [...withoutTarget, next].slice(-PENDING_SESSION_RELEASE_MAX_ENTRIES);
}

export interface FlushPendingReleasesResult {
  remaining: PendingSessionRelease[];
  released: string[];
  /** Seats that exhausted their retry budget and were dropped. */
  abandoned: string[];
}

/**
 * Tries to stop every remembered seat. `stop` resolves `true` when the DELETE
 * was accepted and may throw for a rejected one; either way a failure is kept
 * for a later attempt until the retry budget runs out.
 */
export async function flushPendingReleases(
  entries: PendingSessionRelease[],
  stop: (target: PendingSessionRelease) => Promise<boolean>,
): Promise<FlushPendingReleasesResult> {
  const remaining: PendingSessionRelease[] = [];
  const released: string[] = [];
  const abandoned: string[] = [];

  // Sequential on purpose: each stop is a token-bearing DELETE against the
  // same account, and firing a burst at CloudMatch is what triggers 429s.
  for (const entry of entries) {
    let stopped = false;
    try {
      stopped = await stop(entry);
    } catch {
      stopped = false;
    }
    if (stopped) {
      released.push(entry.sessionId);
      continue;
    }
    const attempts = entry.attempts + 1;
    if (attempts >= PENDING_SESSION_RELEASE_MAX_ATTEMPTS) {
      abandoned.push(entry.sessionId);
      continue;
    }
    remaining.push({ ...entry, attempts });
  }

  return { remaining, released, abandoned };
}
