/**
 * Wi-Fi diagnostics.
 *
 * A fast speed test does not explain a stuttering stream: the number a
 * consumer speed test prints is a *burst* figure, while a stream needs a
 * steady supply of ~35 Mbps with a stable round-trip. The gaps that turn a
 * 260 Mbps line into dropped frames are, in order of frequency:
 *
 *   1. bufferbloat — the router's queue fills while the stream is running, so
 *      latency climbs from single digits to hundreds of milliseconds and the
 *      frames that arrive late are discarded;
 *   2. jitter/loss on the Wi-Fi hop — retransmissions on a congested 2.4 GHz
 *      channel, which a burst download can absorb but a real-time stream
 *      cannot;
 *   3. the negotiated Wi-Fi link rate itself being lower than the internet
 *      connection (an access point across the house);
 *   4. genuine bandwidth shortage — rarer than the three above.
 *
 * Everything here is pure and takes measured samples, so the grading and the
 * verdict are testable without a network or a browser.
 */

import { getAutomaticMaxBitrateMbps } from "../webDefaults";

/** Letter grade shared by every Wi-Fi measurement. */
export type WifiGrade = "a" | "b" | "c" | "d" | "f" | "unknown";

/** Which link problem dominates; drives the headline advice. */
export type WifiBottleneck =
  | "none"
  | "bufferbloat"
  | "jitter"
  | "throughput"
  | "wifiBand"
  | "wifiLink"
  | "unknown";

export interface NetworkInformationSnapshot {
  /** Chromium only: `navigator.connection.effectiveType` ("4g" and friends). */
  effectiveType?: string | null;
  /** Chromium only: estimated downlink in Mbps. Coarse, but free. */
  downlinkMbps?: number | null;
  /** Chromium only: estimated round-trip in ms. */
  downlinkRttMs?: number | null;
  /** Chromium only: the visitor asked the OS to reduce data usage. */
  saveData?: boolean;
}

/**
 * What the browser will admit about the Wi-Fi link itself.
 *
 * Chromium dropped `navigator.connection.type` and the `NetworkInformation`
 * `wifi` extension years ago, so on the web this is frequently empty. The page
 * treats every field as optional and says so instead of implying a measurement
 * it did not take.
 */
export interface AccessPointSnapshot {
  band?: "2.4GHz" | "5GHz" | "6GHz" | null;
  channel?: number | null;
  channelWidthMhz?: number | null;
  /** Negotiated PHY rate between the device and the access point. */
  linkSpeedMbps?: number | null;
  signalStrengthDb?: number | null;
}

export interface WifiDeviceSnapshot {
  viewportWidth: number;
  viewportHeight: number;
  devicePixelRatio: number;
  hardwareConcurrency?: number;
  deviceMemoryGb?: number;
}

/** Instantaneous throughput per sampling window, in Mbps. */
export interface ThroughputSummary {
  medianMbps: number;
  minMbps: number;
  maxMbps: number;
  /** Peak-to-median spread as a percentage; a raw burst score would hide this. */
  variabilityPct: number;
  samples: number;
}

export interface LatencySummary {
  idleMs: number;
  /**
   * Latency under load, or null when no loaded probe succeeded.
   *
   * Null rather than a copy of the idle value: "we could not measure the queue"
   * and "the queue is empty" are different findings, and only one of them means
   * the link is fine.
   */
  loadedMs: number | null;
  /** Added latency under load — the bufferbloat number, null when unmeasured. */
  bufferbloatMs: number | null;
  /** Spread of the idle samples (max − median), the jitter estimate. */
  jitterMs: number;
  idleSamples: number;
  loadedSamples: number;
}

export interface WifiVerdict {
  bottleneck: WifiBottleneck;
  /** Overall grade: the weakest of the measured components. */
  grade: WifiGrade;
  /** Bitrate ceiling this link can carry with headroom, in Mbps. */
  suggestedBitrateMbps: number;
  /** Findings in display order; each is a translation key plus its values. */
  findings: WifiFinding[];
}

export interface WifiFinding {
  key: string;
  values?: Record<string, string | number>;
}

/**
 * Headroom the stream leaves on the link.
 *
 * A stream that occupies most of the measured burst rate sits in the router's
 * queue the whole time, which is exactly how bufferbloat appears. Half the
 * measured rate keeps queueing rare.
 */
const BITRATE_HEADROOM = 0.5;
/** Never squeeze a playable stream below this. */
const MIN_SUGGESTED_BITRATE = 10;
/** Never suggest more than the app's own 1080p60 ceiling. */
const MAX_SUGGESTED_BITRATE = getAutomaticMaxBitrateMbps("1920x1080", 60);

/** Bufferbloat thresholds (added latency under load), in ms. */
const BUFFERBLOAT_GRADES: Array<{ max: number; grade: WifiGrade; key: string }> = [
  { max: 30, grade: "a", key: "bufferbloatExcellent" },
  { max: 60, grade: "b", key: "bufferbloatGood" },
  { max: 100, grade: "c", key: "bufferbloatFair" },
  { max: 200, grade: "d", key: "bufferbloatPoor" },
  { max: Number.POSITIVE_INFINITY, grade: "f", key: "bufferbloatBad" },
];

export function median(values: readonly number[]): number | null {
  const finite = values.filter((value) => Number.isFinite(value)).sort((a, b) => a - b);
  if (finite.length === 0) return null;
  const middle = Math.floor(finite.length / 2);
  return finite.length % 2 === 0 ? (finite[middle - 1] + finite[middle]) / 2 : finite[middle];
}

export function percentile(values: readonly number[], fraction: number): number | null {
  const finite = values.filter((value) => Number.isFinite(value)).sort((a, b) => a - b);
  if (finite.length === 0) return null;
  const clamped = Math.min(0.999, Math.max(0, fraction));
  return finite[Math.floor(clamped * (finite.length - 1))];
}

export function summarizeThroughput(samples: readonly number[]): ThroughputSummary | null {
  const usable = samples.filter((value) => Number.isFinite(value) && value >= 0);
  const mid = median(usable);
  if (mid === null || mid <= 0) return null;
  const min = Math.min(...usable);
  const max = Math.max(...usable);
  return {
    medianMbps: round1(mid),
    minMbps: round1(min),
    maxMbps: round1(max),
    // Burst download reports median; stutter follows the *lulls*, so the gap
    // between the slowest window and the median is the figure worth showing.
    variabilityPct: Math.round(((mid - min) / mid) * 100),
    samples: usable.length,
  };
}

export function summarizeLatency(
  idleSamples: readonly number[],
  loadedSamples: readonly number[],
): LatencySummary | null {
  const idle = median(idleSamples);
  if (idle === null) return null;
  const loaded = median(loadedSamples);
  const spread = percentile(idleSamples, 0.5);
  const worst = percentile(idleSamples, 0.95);
  return {
    idleMs: round1(idle),
    // Without a loaded measurement there is no bufferbloat figure at all:
    // carrying a 0 here would grade as "excellent queue" on a link whose queue
    // was never observed.
    loadedMs: loaded === null ? null : round1(loaded),
    bufferbloatMs: loaded === null ? null : round1(Math.max(0, loaded - idle)),
    jitterMs: spread !== null && worst !== null ? round1(Math.max(0, worst - spread)) : 0,
    idleSamples: idleSamples.filter((value) => Number.isFinite(value)).length,
    loadedSamples: loadedSamples.filter((value) => Number.isFinite(value)).length,
  };
}

export function gradeBufferbloat(increaseMs: number | null): WifiGrade {
  if (increaseMs === null || !Number.isFinite(increaseMs)) return "unknown";
  const band = BUFFERBLOAT_GRADES.find((entry) => increaseMs < entry.max);
  return band?.grade ?? "f";
}

export function bufferbloatFindingKey(increaseMs: number | null): string {
  if (increaseMs === null || !Number.isFinite(increaseMs)) return "bufferbloatUnknown";
  return BUFFERBLOAT_GRADES.find((entry) => increaseMs < entry.max)?.key ?? "bufferbloatBad";
}

/**
 * Throughput grades against what a stream actually needs.
 *
 * 25 Mbps is the floor for 1080p60 in this app's own defaults (40 Mbps
 * ceiling), so anything under that is graded on the stream's terms rather than
 * on a speed-test scale where 25 Mbps looks fast.
 */
export function gradeThroughput(medianMbps: number | null): WifiGrade {
  if (medianMbps === null || !Number.isFinite(medianMbps)) return "unknown";
  if (medianMbps >= 80) return "a";
  if (medianMbps >= 45) return "b";
  if (medianMbps >= 25) return "c";
  if (medianMbps >= 12) return "d";
  return "f";
}

export function gradeLatency(idleMs: number | null): WifiGrade {
  if (idleMs === null || !Number.isFinite(idleMs)) return "unknown";
  if (idleMs <= 20) return "a";
  if (idleMs <= 40) return "b";
  if (idleMs <= 70) return "c";
  if (idleMs <= 120) return "d";
  return "f";
}

export function gradeJitter(jitterMs: number | null): WifiGrade {
  if (jitterMs === null || !Number.isFinite(jitterMs)) return "unknown";
  if (jitterMs <= 5) return "a";
  if (jitterMs <= 12) return "b";
  if (jitterMs <= 25) return "c";
  if (jitterMs <= 50) return "d";
  return "f";
}

const GRADE_ORDER: WifiGrade[] = ["a", "b", "c", "d", "f"];

/** The worse of two grades; `unknown` never wins over a real measurement. */
export function worseGrade(left: WifiGrade, right: WifiGrade): WifiGrade {
  if (left === "unknown") return right;
  if (right === "unknown") return left;
  return GRADE_ORDER.indexOf(left) >= GRADE_ORDER.indexOf(right) ? left : right;
}

export function gradeTranslationKey(grade: WifiGrade): string {
  return `wifiDiagnostics.grade.${grade}`;
}

/**
 * Bitrate ceiling this link can hold with headroom.
 *
 * Deliberately derived from the *median*, not the peak: the peak is the number
 * the browser happened to sustain for one window, and sizing a constant stream
 * against it is how the queue stays full.
 */
export function suggestBitrateMbps(throughput: ThroughputSummary | null): number {
  if (!throughput) return 0;
  const budget = throughput.medianMbps * BITRATE_HEADROOM;
  // A link slower than the playable floor gets no ceiling at all: recommending
  // `MIN_SUGGESTED_BITRATE` here would present a value *above* the measured
  // capacity as safe, which is the opposite of what the figure is for.
  if (budget < MIN_SUGGESTED_BITRATE) return 0;
  const clamped = Math.min(MAX_SUGGESTED_BITRATE, budget);
  return Math.round(clamped / 5) * 5;
}

export interface DiagnoseWifiInput {
  throughput: ThroughputSummary | null;
  latency: LatencySummary | null;
  accessPoint?: AccessPointSnapshot | null;
  network?: NetworkInformationSnapshot | null;
  /**
   * True when the WebRTC probe proved UDP egress works, false when it proved it
   * does not, `"unknown"` when the browser gave no reachability signal.
   */
  udpAvailable?: boolean | "unknown" | null;
}

/**
 * Collapse the measurements into one verdict plus the findings to show.
 *
 * Order is the order a Wi-Fi stream problem actually presents in: the queue
 * first (it is the most common and the most invisible), then jitter, then the
 * raw numbers. The first finding that is genuinely off decides the bottleneck,
 * so the headline always names the thing worth fixing rather than listing five
 * equal complaints.
 */
export function diagnoseWifi(input: DiagnoseWifiInput): WifiVerdict {
  const { throughput, latency } = input;
  const accessPoint = input.accessPoint ?? null;
  const findings: WifiFinding[] = [];

  const throughputGrade = gradeThroughput(throughput?.medianMbps ?? null);
  const latencyGrade = gradeLatency(latency?.idleMs ?? null);
  const jitterGrade = gradeJitter(latency?.jitterMs ?? null);
  const bufferbloatGrade = gradeBufferbloat(latency?.bufferbloatMs ?? null);

  let grade = worseGrade(
    worseGrade(throughputGrade, latencyGrade),
    worseGrade(jitterGrade, bufferbloatGrade),
  );

  let bottleneck: WifiBottleneck = "none";

  // 1. The queue under load.
  //
  // Only reported when it is actually a problem: an "excellent" badge for a
  // healthy queue is noise next to the finding that matters, and with nothing
  // else wrong the panel ends on the plain "healthy" line below.
  const bufferbloatMs = latency?.bufferbloatMs ?? null;
  if (latency && bufferbloatMs === null) {
    // The queue was never observed while loaded. Say so, and do not let the
    // overall badge read "excellent" on a measurement that never happened —
    // but do not invent a failing grade either, so the badge stops at "fair"
    // and the finding, not the colour, carries the message.
    findings.push({ key: "wifiDiagnostics.findings.bufferbloatUnknown" });
    grade = worseGrade(grade, "c");
  } else if (
    latency &&
    bufferbloatMs !== null &&
    latency.loadedMs !== null &&
    bufferbloatMs >= 30
  ) {
    if (bufferbloatMs >= 60) bottleneck = "bufferbloat";
    findings.push({
      key: `wifiDiagnostics.findings.${bufferbloatFindingKey(bufferbloatMs)}`,
      values: { idle: latency.idleMs, loaded: latency.loadedMs, increase: bufferbloatMs },
    });
  }

  // 2. Jitter on the Wi-Fi hop.
  if (latency && latency.jitterMs >= 12) {
    if (bottleneck === "none") bottleneck = "jitter";
    findings.push({
      key: "wifiDiagnostics.findings.jitter",
      values: { jitter: latency.jitterMs },
    });
  }

  // 3. Raw capacity against the stream's own requirement.
  if (throughput) {
    if (throughput.medianMbps < 25) {
      if (bottleneck === "none") bottleneck = "throughput";
      findings.push({
        key: "wifiDiagnostics.findings.throughputLow",
        values: { median: throughput.medianMbps, required: getAutomaticMaxBitrateMbps("1920x1080", 60) },
      });
    } else if (throughput.medianMbps < 45) {
      findings.push({
        key: "wifiDiagnostics.findings.throughputTight",
        values: { median: throughput.medianMbps },
      });
    }
    // A fast median with deep lulls is its own failure mode: the average looks
    // healthy while the stream keeps missing frames.
    if (throughput.variabilityPct >= 40) {
      if (bottleneck === "none") bottleneck = "jitter";
      findings.push({
        key: "wifiDiagnostics.findings.throughputVariance",
        values: { median: throughput.medianMbps, min: throughput.minMbps, drop: throughput.variabilityPct },
      });
    }
  }

  // 4. The Wi-Fi link itself, when the browser will tell us anything.
  const band = accessPoint?.band ?? null;
  if (band === "2.4GHz") {
    if (bottleneck === "none") bottleneck = "wifiBand";
    findings.push({ key: "wifiDiagnostics.findings.band24" });
  }
  const linkSpeed = accessPoint?.linkSpeedMbps ?? null;
  if (linkSpeed !== null && linkSpeed > 0 && linkSpeed < 150) {
    if (bottleneck === "none") bottleneck = "wifiLink";
    findings.push({ key: "wifiDiagnostics.findings.linkSpeedLow", values: { link: Math.round(linkSpeed) } });
  }
  const channelWidth = accessPoint?.channelWidthMhz ?? null;
  if (band === "5GHz" && channelWidth !== null && channelWidth > 0 && channelWidth < 40) {
    findings.push({ key: "wifiDiagnostics.findings.channelWidthNarrow", values: { width: Math.round(channelWidth) } });
  }
  const signal = accessPoint?.signalStrengthDb ?? null;
  if (signal !== null && signal < -70) {
    findings.push({ key: "wifiDiagnostics.findings.signalWeak", values: { signal: Math.round(signal) } });
  }

  // 5. UDP: a stream cannot recover from a TCP-only path.
  if (input.udpAvailable === false) {
    findings.push({ key: "wifiDiagnostics.findings.noUdp" });
    grade = worseGrade(grade, "d");
  }

  // A link with nothing wrong still deserves a confirmation rather than an
  // empty panel.
  if (findings.length === 0) {
    findings.push({ key: "wifiDiagnostics.findings.healthy" });
  }

  const suggestedBitrateMbps = suggestBitrateMbps(throughput);

  return { bottleneck, grade, suggestedBitrateMbps, findings };
}

/**
 * What this app asks of the link, in Mbps, for the resolutions it offers.
 *
 * Taken from `getAutomaticMaxBitrateMbps` so the advice cannot drift from the
 * settings screen's own Auto ceiling.
 */
export function streamRequirements(): Array<{ resolution: string; fps: number; mbps: number }> {
  return [
    { resolution: "1280x720", fps: 60, mbps: getAutomaticMaxBitrateMbps("1280x720", 60) },
    { resolution: "1920x1080", fps: 60, mbps: getAutomaticMaxBitrateMbps("1920x1080", 60) },
    { resolution: "2560x1440", fps: 60, mbps: getAutomaticMaxBitrateMbps("2560x1440", 60) },
    { resolution: "3840x2160", fps: 60, mbps: getAutomaticMaxBitrateMbps("3840x2160", 60) },
  ];
}

/**
 * Pixel budget the current window actually needs.
 *
 * The stream is decoded at the panel's CSS size times the device pixel ratio;
 * on a 1.25× display a "1080p" stream is upscaled and the extra bitrate buys
 * detail nobody sees. Reported so a high DPR is visible as a cost, not a
 * mystery.
 */
export function renderPixelBudget(device: WifiDeviceSnapshot): { width: number; height: number; megapixels: number } {
  const dpr = Number.isFinite(device.devicePixelRatio) && device.devicePixelRatio > 0 ? device.devicePixelRatio : 1;
  const width = Math.round(Math.max(1, device.viewportWidth) * dpr);
  const height = Math.round(Math.max(1, device.viewportHeight) * dpr);
  return { width, height, megapixels: round1((width * height) / 1_000_000) };
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

/**
 * Plain-text report, for pasting into a chat or a bug report.
 *
 * Only measured facts are printed: a missing measurement stays missing rather
 * than becoming a zero that reads like a failing result.
 */
export function formatWifiReport(input: {
  throughput: ThroughputSummary | null;
  latency: LatencySummary | null;
  accessPoint?: AccessPointSnapshot | null;
  network?: NetworkInformationSnapshot | null;
  device: WifiDeviceSnapshot;
  verdict: WifiVerdict;
  udpAvailable?: boolean | "unknown" | null;
  userAgent?: string;
}): string {
  const lines: string[] = ["OpenNOW Wi-Fi 診断"];
  const { throughput, latency, accessPoint, network, device, verdict } = input;
  if (throughput) {
    lines.push(
      `スループット: 中央値 ${throughput.medianMbps} Mbps / 最低 ${throughput.minMbps} Mbps / 最高 ${throughput.maxMbps} Mbps (${throughput.samples} サンプル)`,
    );
  } else {
    lines.push("スループット: 未計測");
  }
  if (latency) {
    lines.push(
      latency.bufferbloatMs === null || latency.loadedMs === null
        ? `遅延: アイドル ${latency.idleMs} ms / 負荷時 未計測 / ジッター ${latency.jitterMs} ms`
        : `遅延: アイドル ${latency.idleMs} ms / 負荷時 ${latency.loadedMs} ms (増加 ${latency.bufferbloatMs} ms) / ジッター ${latency.jitterMs} ms`,
    );
  } else {
    lines.push("遅延: 未計測");
  }
  if (accessPoint && (accessPoint.band || accessPoint.linkSpeedMbps)) {
    lines.push(
      `Wi-Fi リンク: ${accessPoint.band ?? "不明"} / リンク速度 ${accessPoint.linkSpeedMbps ?? "不明"} Mbps / チャンネル幅 ${accessPoint.channelWidthMhz ?? "不明"} MHz`,
    );
  }
  if (network) {
    lines.push(
      `ブラウザ推定: ${network.effectiveType ?? "不明"} / 下り ${network.downlinkMbps ?? "不明"} Mbps / RTT ${network.downlinkRttMs ?? "不明"} ms`,
    );
  }
  if (typeof input.udpAvailable === "boolean") {
    lines.push(`UDP (WebRTC ICE): ${input.udpAvailable ? "利用可" : "利用不可"}`);
  }
  const budget = renderPixelBudget(device);
  lines.push(`描画ピクセル: ${budget.width}x${budget.height} (${budget.megapixels} MP)`);
  lines.push(`判定: ${verdict.bottleneck} / 総合 ${verdict.grade}`);
  if (verdict.suggestedBitrateMbps > 0) {
    lines.push(`推奨ビットレート上限: ${verdict.suggestedBitrateMbps} Mbps`);
  }
  if (input.userAgent) lines.push(`UA: ${input.userAgent}`);
  return lines.join("\n");
}
