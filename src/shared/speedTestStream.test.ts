import { describe, expect, it } from "vitest";

import { DIAGNOSTICS_STREAM_COUNT, SPEED_TEST_STREAM, diagnosticsThroughputCeilingMbps } from "./speedTestStream";

/**
 * The page and the server share these numbers. The interesting property is not
 * the values themselves but that they stay consistent with each other: a page
 * that opened more streams than the server allows would see 429s mid-run, and a
 * ceiling the page does not know about would make it report the probe's limit as
 * the line's speed.
 */
describe("diagnostics stream limits", () => {
  it("keeps the page's stream count under the server's concurrent cap", () => {
    expect(DIAGNOSTICS_STREAM_COUNT).toBeLessThanOrEqual(SPEED_TEST_STREAM.maxConcurrent);
    // With headroom: a run in a second tab must not collide with the first.
    expect(SPEED_TEST_STREAM.maxConcurrent).toBeGreaterThan(DIAGNOSTICS_STREAM_COUNT);
  });

  it("can fill a fast home link but not a gigabit one", () => {
    // The measured 260 Mbps link has to be saturated for the loaded-latency
    // probe to mean anything; a gigabit line must stay out of reach so one
    // visitor cannot exhaust the server's egress.
    const ceiling = diagnosticsThroughputCeilingMbps();
    expect(ceiling).toBeGreaterThanOrEqual(260);
    expect(ceiling).toBeLessThan(1000);
  });

  it("reports the ceiling from the same numbers the server writes with", () => {
    const expected = Math.round(
      (SPEED_TEST_STREAM.pacedBytesPerSecond * DIAGNOSTICS_STREAM_COUNT * 8) / 1_000_000,
    );
    expect(diagnosticsThroughputCeilingMbps()).toBe(expected);
  });
});
