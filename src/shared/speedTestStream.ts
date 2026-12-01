/**
 * Limits of the diagnostics saturation stream, shared by the server and the
 * page that reports the result.
 *
 * The page has to know these numbers for one reason: the measurement is
 * *paced*, so a link faster than the probe can produce will measure the probe,
 * not the link. Saying "300 Mbps" on a gigabit line would be wrong, and saying
 * nothing would be worse — the page instead reports the figure as a lower bound.
 */
export const SPEED_TEST_STREAM = {
  /** Paced write rate for one response, in bytes per second (≈ 100 Mbps). */
  pacedBytesPerSecond: 12_500_000,
  /** Concurrent streams one client may hold. */
  maxConcurrent: 4,
  /** Hard cap on a single response, in bytes. */
  maxResponseBytes: 128 * 1024 * 1024,
} as const;

/** Streams the diagnostics page opens at once. Must stay under `maxConcurrent`. */
export const DIAGNOSTICS_STREAM_COUNT = 3;

/**
 * Aggregate ceiling of one diagnostics run, in Mbps.
 *
 * Three paced streams: a link faster than this records the ceiling, and the page
 * labels the throughput as "at least" rather than pretending it measured more.
 */
export function diagnosticsThroughputCeilingMbps(): number {
  return Math.round(
    (SPEED_TEST_STREAM.pacedBytesPerSecond * DIAGNOSTICS_STREAM_COUNT * 8) / 1_000_000,
  );
}
