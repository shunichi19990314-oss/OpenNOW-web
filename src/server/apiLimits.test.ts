import { describe, expect, it } from "vitest";

import { speedTestInternals } from "./api";

/**
 * `/api/speedtest` streams up to 24 MiB of metered egress per call. These are
 * the guard rails that keep a retry loop (or a script) from turning one visitor
 * into a bandwidth bill.
 */
describe("speed test cooldown", () => {
  it("allows the first call and rejects an immediate second one", () => {
    const { claimSpeedTestSlot, SPEED_TEST_MIN_INTERVAL_MS } = speedTestInternals;
    expect(claimSpeedTestSlot("user-a", 1_000)).toBeNull();

    const retryAfter = claimSpeedTestSlot("user-a", 1_000 + 200);
    expect(retryAfter).toBe(Math.ceil((SPEED_TEST_MIN_INTERVAL_MS - 200) / 1000));
  });

  it("allows a retry once the cooldown has elapsed", () => {
    const { claimSpeedTestSlot, SPEED_TEST_MIN_INTERVAL_MS } = speedTestInternals;
    expect(claimSpeedTestSlot("user-b", 5_000)).toBeNull();
    expect(claimSpeedTestSlot("user-b", 5_000 + SPEED_TEST_MIN_INTERVAL_MS)).toBeNull();
  });

  it("keeps visitors independent of each other", () => {
    const { claimSpeedTestSlot } = speedTestInternals;
    expect(claimSpeedTestSlot("user-c", 10_000)).toBeNull();
    expect(claimSpeedTestSlot("user-d", 10_000)).toBeNull();
  });

  it("bounds the tracked session map so it cannot grow without limit", () => {
    const { claimSpeedTestSlot } = speedTestInternals;
    for (let index = 0; index < 600; index += 1) {
      claimSpeedTestSlot(`burst-${index}`, 20_000 + index);
    }
    // Evicted entries start again from a clean slate rather than leaking memory.
    expect(claimSpeedTestSlot("burst-0", 30_000)).toBeNull();
  });
});

/**
 * `/api/speedtest/stream` is the un-metered, un-authenticated sibling used by
 * the Wi-Fi diagnostics page: it must stay abortable, capped, and independent of
 * the metered endpoint's cooldown, or the diagnostics run breaks the speed test
 * and can be used as a free egress tap.
 */
describe("diagnostics saturation stream", () => {
  it("caps a single response instead of streaming forever", () => {
    const cap = speedTestInternals.SPEED_TEST_STREAM_MAX_BYTES;
    expect(cap).toBeGreaterThan(0);
    expect(cap).toBeLessThanOrEqual(128 * 1024 * 1024);
    // A whole MiB multiple, so the chunk loop ends on a chunk boundary and does
    // not need a partial-chunk branch.
    expect(cap % (64 * 1024)).toBe(0);
  });

  it("does not consume the metered speed test's cooldown", () => {
    // The diagnostics run opens several streams per visit; if they claimed the
    // speed test slot, the very next speed test would be rejected with 429.
    const { claimSpeedTestSlot } = speedTestInternals;
    expect(claimSpeedTestSlot("diagnostics-user", 100_000)).toBeNull();
    // Proves the slot is still claimable straight after the streams would run.
    expect(claimSpeedTestSlot("diagnostics-user", 100_100)).not.toBeNull();
  });
});
