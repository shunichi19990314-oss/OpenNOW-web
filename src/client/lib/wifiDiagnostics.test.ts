import { describe, expect, it } from "vitest";

import {
  diagnoseWifi,
  formatWifiReport,
  gradeBufferbloat,
  gradeJitter,
  gradeLatency,
  gradeThroughput,
  median,
  percentile,
  renderPixelBudget,
  streamRequirements,
  suggestBitrateMbps,
  summarizeLatency,
  summarizeThroughput,
  worseGrade,
} from "./wifiDiagnostics";

/**
 * The Wi-Fi page exists because a fast speed test did not explain a stuttering
 * stream. The reported numbers (260 Mbps down, 6 ms idle, 315 ms loaded) are
 * the regression fixture: they must be graded as "plenty of bandwidth, badly
 * queued", never as "good connection".
 */
describe("wi-fi summaries", () => {
  it("takes the median so one burst window cannot set the score", () => {
    expect(median([10, 20, 300])).toBe(20);
    expect(median([10, 20])).toBe(15);
    expect(median([])).toBeNull();
    expect(median([Number.NaN, 5])).toBe(5);
  });

  it("reads the slowest window as the variance that causes stutter", () => {
    const summary = summarizeThroughput([260, 260, 250, 60]);
    expect(summary?.medianMbps).toBe(255);
    expect(summary?.minMbps).toBe(60);
    // The peak-hiding figure: (255 - 60) / 255 ≈ 76%.
    expect(summary?.variabilityPct).toBe(76);
  });

  it("refuses to summarize an empty or zero sample set", () => {
    expect(summarizeThroughput([])).toBeNull();
    expect(summarizeThroughput([0, 0])).toBeNull();
  });

  it("computes bufferbloat as the added latency under load", () => {
    // The reported measurement: 6 ms idle, 315 ms while loaded.
    const summary = summarizeLatency([6, 7, 6, 5], [315, 320, 310, 300]);
    expect(summary?.idleMs).toBe(6);
    // The median of an even sample count is the mean of the middle two.
    expect(summary?.loadedMs).toBe(312.5);
    expect(summary?.bufferbloatMs).toBe(306.5);
  });

  it("leaves the bufferbloat figure null when nothing was measured under load", () => {
    // A missing measurement must not read as a perfect 0 ms increase: `0` would
    // grade as an excellent queue on a link whose queue was never observed.
    const summary = summarizeLatency([6, 6], []);
    expect(summary?.loadedSamples).toBe(0);
    expect(summary?.bufferbloatMs).toBeNull();
    expect(summary?.loadedMs).toBeNull();
  });

  it("estimates jitter from the spread of the idle samples", () => {
    const summary = summarizeLatency([5, 6, 7, 40], []);
    expect(summary?.jitterMs).toBeGreaterThan(0);
    // Nearest-rank without interpolation: the 95th percentile of 4 samples
    // is the 3rd.
    expect(percentile([1, 2, 3, 4], 0.95)).toBe(3);
  });
});

describe("wi-fi grading", () => {
  it("grades throughput against what the stream needs, not a speed-test scale", () => {
    expect(gradeThroughput(260)).toBe("a");
    expect(gradeThroughput(45)).toBe("b");
    expect(gradeThroughput(25)).toBe("c");
    expect(gradeThroughput(12)).toBe("d");
    expect(gradeThroughput(4)).toBe("f");
    expect(gradeThroughput(null)).toBe("unknown");
  });

  it("grades bufferbloat on the increase, with single-digit latency as A", () => {
    expect(gradeBufferbloat(10)).toBe("a");
    expect(gradeBufferbloat(45)).toBe("b");
    expect(gradeBufferbloat(80)).toBe("c");
    expect(gradeBufferbloat(150)).toBe("d");
    expect(gradeBufferbloat(309)).toBe("f");
    expect(gradeBufferbloat(null)).toBe("unknown");
  });

  it("grades idle latency and jitter on their own scales", () => {
    expect(gradeLatency(6)).toBe("a");
    expect(gradeLatency(55)).toBe("c");
    expect(gradeLatency(200)).toBe("f");
    expect(gradeJitter(2)).toBe("a");
    expect(gradeJitter(18)).toBe("c");
    expect(gradeJitter(80)).toBe("f");
  });

  it("keeps the worst grade and ignores `unknown`", () => {
    expect(worseGrade("a", "d")).toBe("d");
    expect(worseGrade("unknown", "b")).toBe("b");
    expect(worseGrade("f", "unknown")).toBe("f");
    expect(worseGrade("unknown", "unknown")).toBe("unknown");
  });
});

describe("wi-fi verdict", () => {
  it("names bufferbloat on a fast link with a loaded queue", () => {
    // The report that produced this page: 260 Mbps, 6 ms idle, 315 ms loaded.
    const verdict = diagnoseWifi({
      throughput: summarizeThroughput([260, 255, 250, 240]),
      latency: summarizeLatency([6, 6, 7, 5], [315, 320, 310, 300]),
      udpAvailable: true,
    });
    expect(verdict.bottleneck).toBe("bufferbloat");
    expect(verdict.grade).toBe("f");
    // Half the median, capped at the app's own 1080p60 ceiling.
    expect(verdict.suggestedBitrateMbps).toBe(40);
    expect(verdict.findings[0].key).toBe("wifiDiagnostics.findings.bufferbloatBad");
    expect(verdict.findings[0].values).toMatchObject({ idle: 6, loaded: 312.5, increase: 306.5 });
  });

  it("names the missing bandwidth when the link cannot carry 1080p60", () => {
    const verdict = diagnoseWifi({
      throughput: summarizeThroughput([18, 17, 16]),
      latency: summarizeLatency([8, 9, 8], [10, 11, 9]),
    });
    expect(verdict.bottleneck).toBe("throughput");
    expect(verdict.findings.some((finding) => finding.key === "wifiDiagnostics.findings.throughputLow")).toBe(true);
    // 17 Mbps median → 8.5 Mbps of headroom, below the playable floor: there is
    // no ceiling that is both safe and playable, so none is suggested rather
    // than recommending 10 Mbps on a link that measured 17.
    expect(verdict.suggestedBitrateMbps).toBe(0);
  });

  it("flags a healthy link instead of showing an empty panel", () => {
    const verdict = diagnoseWifi({
      throughput: summarizeThroughput([300, 310, 290]),
      latency: summarizeLatency([5, 6, 5], [8, 9, 8]),
      udpAvailable: true,
    });
    expect(verdict.bottleneck).toBe("none");
    expect(verdict.grade).toBe("a");
    expect(verdict.findings.map((finding) => finding.key)).toEqual(["wifiDiagnostics.findings.healthy"]);
  });

  it("calls out a 2.4 GHz band and a weak negotiated link rate", () => {
    const verdict = diagnoseWifi({
      throughput: summarizeThroughput([300, 300]),
      latency: summarizeLatency([8, 8], [10, 10]),
      accessPoint: { band: "2.4GHz", linkSpeedMbps: 72, signalStrengthDb: -78 },
      udpAvailable: true,
    });
    const keys = verdict.findings.map((finding) => finding.key);
    expect(keys).toContain("wifiDiagnostics.findings.band24");
    expect(keys).toContain("wifiDiagnostics.findings.linkSpeedLow");
    expect(keys).toContain("wifiDiagnostics.findings.signalWeak");
    // The band is the first thing to change, so it owns the headline.
    expect(verdict.bottleneck).toBe("wifiBand");
  });

  it("downgrades a link without UDP egress", () => {
    const verdict = diagnoseWifi({
      throughput: summarizeThroughput([100, 100]),
      latency: summarizeLatency([20, 20], [25, 25]),
      udpAvailable: false,
    });
    expect(verdict.findings.some((finding) => finding.key === "wifiDiagnostics.findings.noUdp")).toBe(true);
    expect(verdict.grade).toBe("d");
  });

  it("never invents a measurement it does not have", () => {
    const verdict = diagnoseWifi({ throughput: null, latency: null });
    expect(verdict.grade).toBe("unknown");
    expect(verdict.suggestedBitrateMbps).toBe(0);
    expect(verdict.findings).toHaveLength(1);
  });
});

describe("wi-fi advice inputs", () => {
  it("suggests half the median, rounded to 5 Mbps and bounded", () => {
    expect(suggestBitrateMbps({ medianMbps: 260, minMbps: 200, maxMbps: 300, variabilityPct: 20, samples: 4 })).toBe(40);
    // 16 Mbps → 8 Mbps of headroom, under the floor, so no safe ceiling exists.
    expect(suggestBitrateMbps({ medianMbps: 16, minMbps: 10, maxMbps: 20, variabilityPct: 30, samples: 4 })).toBe(0);
    // 24 Mbps → 12 Mbps, the first median that yields a playable ceiling.
    expect(suggestBitrateMbps({ medianMbps: 24, minMbps: 20, maxMbps: 26, variabilityPct: 20, samples: 4 })).toBe(10);
    expect(suggestBitrateMbps({ medianMbps: 900, minMbps: 700, maxMbps: 950, variabilityPct: 10, samples: 4 })).toBe(40);
    expect(suggestBitrateMbps(null)).toBe(0);
  });

  it("states what the app itself asks of the link", () => {
    const requirements = streamRequirements();
    expect(requirements.map((entry) => entry.resolution)).toEqual([
      "1280x720",
      "1920x1080",
      "2560x1440",
      "3840x2160",
    ]);
    // 1080p60 keeps the same 40 Mbps ceiling the settings screen shows for Auto.
    expect(requirements.find((entry) => entry.resolution === "1920x1080")?.mbps).toBe(40);
    expect(requirements[0].mbps).toBeLessThan(requirements[3].mbps);
  });

  it("reports the pixel budget the panel actually needs", () => {
    const budget = renderPixelBudget({
      viewportWidth: 1568,
      viewportHeight: 882,
      devicePixelRatio: 1.25,
    });
    expect(budget.width).toBe(1960);
    expect(budget.height).toBe(1103);
    expect(budget.megapixels).toBe(2.2);
  });
});

describe("wi-fi report", () => {
  it("prints measured values and omits the ones it does not have", () => {
    const throughput = summarizeThroughput([260, 255, 250]);
    const latency = summarizeLatency([6, 6], [315, 310]);
    const verdict = diagnoseWifi({ throughput, latency, udpAvailable: true });
    const report = formatWifiReport({
      throughput,
      latency,
      device: { viewportWidth: 1568, viewportHeight: 882, devicePixelRatio: 1.25 },
      verdict,
      udpAvailable: true,
    });
    expect(report).toContain("中央値 255 Mbps");
    expect(report).toContain("負荷時 312.5 ms");
    expect(report).toContain("UDP (WebRTC ICE): 利用可");
    expect(report).toContain("判定: bufferbloat");
    // Nothing was said about the access point, so no line claims to know it.
    expect(report).not.toContain("Wi-Fi リンク");
  });

  it("says 未計測 rather than zero when a probe did not run", () => {
    const verdict = diagnoseWifi({ throughput: null, latency: null });
    const report = formatWifiReport({
      throughput: null,
      latency: null,
      device: { viewportWidth: 1000, viewportHeight: 700, devicePixelRatio: 1 },
      verdict,
    });
    expect(report).toContain("スループット: 未計測");
    expect(report).toContain("遅延: 未計測");
    expect(report).not.toContain("推奨ビットレート");
  });
});

describe("unmeasured and unsafe cases", () => {
  it("does not grade an unmeasured queue as healthy", () => {
    // Idle probes succeeded, every loaded probe failed. Reporting grade "a"
    // here (or a 0 ms increase) would tell the visitor their queue is fine
    // based on nothing.
    const verdict = diagnoseWifi({
      throughput: summarizeThroughput([300, 310, 290]),
      latency: summarizeLatency([6, 6, 7], []),
      udpAvailable: true,
    });
    expect(verdict.grade).not.toBe("a");
    expect(verdict.bottleneck).toBe("none");
    expect(verdict.findings[0].key).toBe("wifiDiagnostics.findings.bufferbloatUnknown");
    // The healthy confirmation must not appear alongside "not measured".
    expect(verdict.findings.map((finding) => finding.key)).not.toContain("wifiDiagnostics.findings.healthy");
  });

  it("never suggests a ceiling above what was measured", () => {
    // 6 Mbps median: half is 3 Mbps. The old floor of 10 Mbps recommended a
    // bitrate 66% above the measured capacity and called it safe.
    const verdict = diagnoseWifi({
      throughput: summarizeThroughput([6, 5, 7]),
      latency: summarizeLatency([40, 42], [60, 62]),
    });
    expect(verdict.suggestedBitrateMbps).toBe(0);
    expect(verdict.bottleneck).toBe("throughput");
  });

  it("treats an unknown UDP verdict as unmeasured, not as blocked", () => {
    const known = diagnoseWifi({
      throughput: summarizeThroughput([300, 310]),
      latency: summarizeLatency([5, 6], [8, 9]),
      udpAvailable: "unknown",
    });
    expect(known.findings.map((finding) => finding.key)).not.toContain("wifiDiagnostics.findings.noUdp");
    // A proven block still counts, and still caps the grade.
    const blocked = diagnoseWifi({
      throughput: summarizeThroughput([300, 310]),
      latency: summarizeLatency([5, 6], [8, 9]),
      udpAvailable: false,
    });
    expect(blocked.findings.map((finding) => finding.key)).toContain("wifiDiagnostics.findings.noUdp");
    expect(worseGrade(blocked.grade, "d")).toBe(blocked.grade);
  });

  it("prints 未計測 instead of a fabricated loaded latency in the report", () => {
    const report = formatWifiReport({
      throughput: summarizeThroughput([260, 255]),
      latency: summarizeLatency([6, 6], []),
      accessPoint: null,
      network: null,
      device: { viewportWidth: 1920, viewportHeight: 1080, devicePixelRatio: 1 },
      verdict: diagnoseWifi({ throughput: summarizeThroughput([260, 255]), latency: summarizeLatency([6, 6], []) }),
    });
    expect(report).toContain("負荷時 未計測");
    expect(report).not.toContain("増加 0 ms");
  });
});
