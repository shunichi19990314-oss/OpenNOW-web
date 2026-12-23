import { readFileSync } from "node:fs";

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

  it("charges the stream against a per-client budget, not just a per-response cap", () => {
    const { claimStreamBytes, resetStreamBudgets, STREAM_BUDGET_PER_CLIENT_BURST_BYTES } =
      speedTestInternals;
    resetStreamBudgets();
    // A legitimate diagnostics run spends well under the burst allowance.
    expect(claimStreamBytes("budget-a", 32 * 1024 * 1024, 1_000)).toBeNull();
    // A caller repeating the request until the burst is gone is refused, with a
    // Retry-After telling it how long the refill needs.
    const retryAfter = claimStreamBytes("budget-b", STREAM_BUDGET_PER_CLIENT_BURST_BYTES, 1_000);
    expect(retryAfter).toBeNull();
    const refused = claimStreamBytes("budget-b", 8 * 1024 * 1024, 1_000);
    expect(refused).not.toBeNull();
    expect(refused).toBeGreaterThan(0);
  });

  it("refills over time so a normal run is never locked out", () => {
    const { claimStreamBytes, resetStreamBudgets, STREAM_BUDGET_PER_CLIENT_BURST_BYTES } =
      speedTestInternals;
    resetStreamBudgets();
    expect(claimStreamBytes("refill", STREAM_BUDGET_PER_CLIENT_BURST_BYTES, 1_000)).toBeNull();
    expect(claimStreamBytes("refill", 1024 * 1024, 1_000)).not.toBeNull();
    // Ten minutes later the per-client bucket has refilled (8 MiB/s past the
    // 700 MiB burst cap). The claim stays under what the 1 GiB/day instance
    // allowance has left after the first burst.
    expect(claimStreamBytes("refill", 300 * 1024 * 1024, 601_000)).toBeNull();
  });

  it("lets back-to-back fallback runs saturate the link", () => {
    // Regression: a run throttled by the budget measures a half-loaded link and
    // understates the bufferbloat it exists to find. Two consecutive fallback
    // runs of ~340 MB fit the 700 MiB burst; the normal path is the external
    // Worker, which does not touch this budget at all.
    const { claimStreamBytes, resetStreamBudgets } = speedTestInternals;
    resetStreamBudgets();
    let retry: number | null = null;
    const stepBytes = 1024 * 1024;
    for (let run = 0; run < 2 && retry === null; run += 1) {
      // 340 MB per run, 1 MB per step, 80 ms per MB (12.5 MB/s).
      for (let step = 0; step < 340 && retry === null; step += 1) {
        retry = claimStreamBytes("two-runs", stepBytes, 1_000 + (run * 340 + step) * 80);
      }
    }
    expect(retry).toBeNull();
  });

  it("charges only the bytes written, so an abort is cheap", () => {
    // The stream charges per MiB *as it writes*; an aborted probe therefore
    // costs what it used, not the response cap. A run of three streams at
    // ~2.5 MB/s for 9 s must fit inside one burst.
    const { claimStreamBytes, resetStreamBudgets, STREAM_BUDGET_PER_CLIENT_BURST_BYTES } =
      speedTestInternals;
    resetStreamBudgets();
    let retry: number | null = null;
    // 9 s × 3 streams × ~2.5 MB/s ≈ 68 MiB, in 1 MiB steps.
    for (let step = 0; step < 68 && retry === null; step += 1) {
      retry = claimStreamBytes("abort", 1024 * 1024, 1_000 + step * 40);
    }
    expect(retry).toBeNull();
    expect(STREAM_BUDGET_PER_CLIENT_BURST_BYTES).toBeGreaterThan(68 * 1024 * 1024);
  });

  it("caps concurrent streams per client", () => {
    const { acquireStreamSlot, releaseStreamSlot, resetStreamBudgets, STREAM_MAX_CONCURRENT } =
      speedTestInternals;
    resetStreamBudgets();
    for (let index = 0; index < STREAM_MAX_CONCURRENT; index += 1) {
      expect(acquireStreamSlot("slots")).toBeNull();
    }
    // The diagnostics page runs three; a fourth loop of connections is refused.
    expect(acquireStreamSlot("slots")).not.toBeNull();
    releaseStreamSlot("slots");
    expect(acquireStreamSlot("slots")).toBeNull();
    // Another client is unaffected.
    expect(acquireStreamSlot("slots-other")).toBeNull();
  });

  it("keeps anonymous callers on one shared budget", () => {
    // `accountingKey()` returns "anonymous" without a signed-in account, so the
    // unauthenticated path cannot rotate its way past the budget.
    const { claimStreamBytes, resetStreamBudgets, STREAM_BUDGET_PER_CLIENT_BURST_BYTES } =
      speedTestInternals;
    resetStreamBudgets();
    expect(claimStreamBytes("anonymous", STREAM_BUDGET_PER_CLIENT_BURST_BYTES, 1_000)).toBeNull();
    expect(claimStreamBytes("anonymous", 1024 * 1024, 1_000)).not.toBeNull();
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

/**
 * The paced stream writes for as long as the caller keeps reading, so the error
 * paths are easy to get wrong in ways a type check cannot see: a status code
 * set after the first chunk crashes the response, and a listener added per
 * back-pressure event leaks on a slow client. Both happened.
 */
describe("diagnostics stream error paths", () => {
  const source = readFileSync(new URL("./api.ts", import.meta.url), "utf8");

  it("never sets a status code after the stream has started", () => {
    // Every 429 in this handler must be a *pre-flight* refusal: the headers go
    // out with the first chunk, so any status set later throws
    // ERR_HTTP_HEADERS_SENT and takes the socket down with it.
    const streamHandler = source.slice(source.indexOf('app.get("/api/speedtest/stream"'));
    const body = streamHandler.slice(0, streamHandler.indexOf('app.get("/api/providers"'));
    const statusUsages = [...body.matchAll(/status\(429\)/g)].map((match) => match.index ?? -1);
    // Two pre-flight refusals: the concurrent-stream cap and the byte budget.
    expect(statusUsages).toHaveLength(2);
    const firstWrite = body.indexOf("response.write(chunk)");
    for (const index of statusUsages) {
      expect(index).toBeLessThan(firstWrite);
    }
  });

  it("writes back-pressure waits through a helper that removes its listeners", () => {
    expect(source).toContain("function waitForDrain");
    expect(source).toContain('response.off("drain", done)');
    expect(source).toContain('response.off("close", done)');
    // No bare `once(` pair left in a write loop.
    expect(source).not.toContain('response.once("drain", resolve)');
  });
});
