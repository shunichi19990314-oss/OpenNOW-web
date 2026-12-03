import { describe, expect, it } from "vitest";

import {
  PENDING_SESSION_RELEASE_MAX_ATTEMPTS,
  PENDING_SESSION_RELEASE_MAX_ENTRIES,
  enqueuePendingSessionRelease,
  flushPendingReleases,
  loadPendingSessionReleases,
  savePendingSessionReleases,
  type PendingSessionRelease,
} from "./pendingSessionReleases";

/**
 * A cancelled queue used to leave a live rig seat behind, and the visitor's
 * next launch was refused with 3237093643
 * 「セッションの上限に達しました。すでに別のセッションが実行中の可能性があります。」
 * These tests pin the bookkeeping that now guarantees the seat is released.
 */

function memoryStorage(initial?: string): Pick<Storage, "getItem" | "setItem" | "removeItem"> {
  let value = initial ?? null;
  return {
    getItem: () => value,
    setItem: (_key: string, next: string) => {
      value = next;
    },
    removeItem: () => {
      value = null;
    },
  };
}

const seat: PendingSessionRelease = {
  sessionId: "session-1",
  streamingBaseUrl: "https://np-ams-1.cloudmatchbeta.nvidiagrid.net",
  serverIp: "1.2.3.4",
  zone: "prod",
  clientId: "client-1",
  deviceId: "device-1",
  attempts: 0,
};

describe("pending session releases", () => {
  it("round-trips a queued seat through storage", () => {
    const storage = memoryStorage();
    savePendingSessionReleases([seat], storage);
    expect(loadPendingSessionReleases(storage)).toEqual([seat]);
  });

  it("survives malformed storage instead of breaking a launch", () => {
    expect(loadPendingSessionReleases(memoryStorage("not json"))).toEqual([]);
    expect(loadPendingSessionReleases(memoryStorage('{"sessionId":"x"}'))).toEqual([]);
    expect(loadPendingSessionReleases(memoryStorage('[{"nope":1},{"sessionId":"keep-me"}]'))).toEqual([
      { sessionId: "keep-me", attempts: 0, streamingBaseUrl: undefined, serverIp: undefined, zone: undefined, clientId: undefined, deviceId: undefined },
    ]);
  });

  it("clears the key once nothing is left to release", () => {
    const storage = memoryStorage();
    savePendingSessionReleases([seat], storage);
    savePendingSessionReleases([], storage);
    expect(storage.getItem("opennow.web.pendingSessionReleases")).toBeNull();
  });

  it("re-queuing the same seat refreshes routing data but keeps the attempt count", () => {
    const first = enqueuePendingSessionRelease([], { ...seat, attempts: 1 });
    const second = enqueuePendingSessionRelease(first, { ...seat, serverIp: "9.9.9.9", attempts: undefined });
    expect(second).toHaveLength(1);
    expect(second[0].serverIp).toBe("9.9.9.9");
    expect(second[0].attempts).toBe(1);
  });

  it("bounds how many seats it remembers", () => {
    let entries: PendingSessionRelease[] = [];
    for (let index = 0; index < PENDING_SESSION_RELEASE_MAX_ENTRIES + 4; index += 1) {
      entries = enqueuePendingSessionRelease(entries, { ...seat, sessionId: `session-${index}`, attempts: 0 });
    }
    expect(entries).toHaveLength(PENDING_SESSION_RELEASE_MAX_ENTRIES);
    expect(entries[entries.length - 1].sessionId).toBe(`session-${PENDING_SESSION_RELEASE_MAX_ENTRIES + 3}`);
  });

  it("drops a seat only after the stop succeeds", async () => {
    const result = await flushPendingReleases([seat], async () => true);
    expect(result.released).toEqual(["session-1"]);
    expect(result.remaining).toEqual([]);
    expect(result.abandoned).toEqual([]);
  });

  it("keeps a refused stop for the next launch", async () => {
    const result = await flushPendingReleases([seat], async () => {
      throw new Error("403 This stream does not belong to the current browser session.");
    });
    expect(result.released).toEqual([]);
    expect(result.remaining).toEqual([{ ...seat, attempts: 1 }]);
    expect(result.abandoned).toEqual([]);
  });

  it("stops retrying a seat that never resolves, so it cannot block launches forever", async () => {
    const exhausted = { ...seat, attempts: PENDING_SESSION_RELEASE_MAX_ATTEMPTS - 1 };
    const result = await flushPendingReleases([exhausted], async () => false);
    expect(result.remaining).toEqual([]);
    expect(result.abandoned).toEqual(["session-1"]);
  });

  it("releases independently of the order the replayed stops finish", async () => {
    const seen: string[] = [];
    const result = await flushPendingReleases(
      [seat, { ...seat, sessionId: "session-2" }],
      async (entry) => {
        seen.push(entry.sessionId);
        return entry.sessionId === "session-2";
      },
    );
    expect(seen).toEqual(["session-1", "session-2"]);
    expect(result.released).toEqual(["session-2"]);
    expect(result.remaining.map((entry) => entry.sessionId)).toEqual(["session-1"]);
  });
});
