import { readFileSync } from "node:fs";

import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { WifiDiagnosticsPage } from "./WifiDiagnosticsPage";

/**
 * Static-render guards for the Wi-Fi diagnostics page.
 *
 * There is no DOM and no network here, so the probe results cannot be produced
 * in a test; what can be pinned is that the page renders before any measurement
 * *without inventing numbers*. That matters more than usual for this page: a
 * diagnostics screen that shows `0 ms` for a probe it never ran is worse than
 * one that shows nothing, because the visitor reads it as a failing result.
 */
function render(props: Parameters<typeof WifiDiagnosticsPage>[0] = {}): string {
  return renderToStaticMarkup(<WifiDiagnosticsPage {...props} />);
}

describe("WifiDiagnosticsPage", () => {
  it("renders the page before anything has been measured", () => {
    const markup = render();
    expect(markup).toContain("wifi-page");
    expect(markup).toContain("Wi-Fi 診断");
    expect(markup).toContain("計測を開始");
  });

  it("shows a placeholder instead of a zero for every unmeasured metric", () => {
    const markup = render();
    // Four cards, four dashes: throughput, idle latency, jitter, bufferbloat.
    expect(markup.match(/wifi-card-value/g)).toHaveLength(4);
    expect(markup).toContain("—");
    expect(markup).toContain("未計測");
    // A fabricated `0` next to `ms` would read as a perfect measurement.
    expect(markup).not.toContain(">0<");
  });

  it("does not show a verdict before there is one", () => {
    const markup = render();
    expect(markup).not.toContain("wifi-verdict");
    // The copy action only makes sense once a report exists.
    expect(markup).not.toContain("wifi-secondary-action\">結果をコピー");
  });

  it("offers the route into the settings that actually change the result", () => {
    const markup = render({ onOpenStreamSettings: () => {} });
    expect(markup).toContain("ビデオ設定を開く");
  });

  it("states the app's own bandwidth requirement while idle", () => {
    // The requirement table does not need a measurement, and it is the piece
    // that lets the visitor compare a speed test against what the stream uses.
    const markup = render();
    expect(markup).toContain("1920x1080 · 60 fps");
    expect(markup).toContain("40 Mbps");
    expect(markup).toContain("このアプリが回線に要求する速度");
  });

  it("says the Wi-Fi band is not available rather than guessing it", () => {
    const markup = render();
    expect(markup).toContain("Wi-Fi リンクの情報");
    // Band, link class and UDP are all unknown until measured.
    expect(markup).toContain("取得できません");
    // The *value* must not claim a band. `2.4GHz` does appear in the advice
    // list ("2.4 GHz is crowded"), which is guidance, not a measurement.
    expect(markup).not.toMatch(/<dd>\s*(2\.4|5|6)\s*GHz\s*<\/dd>/);
  });

  it("lists the ordered checks, which need no measurement either", () => {
    const markup = render();
    expect(markup).toContain("順に試すこと");
    expect(markup).toContain("QoS / SQM");
    expect(markup).toContain("LAN ケーブル");
  });
});

describe("Wi-Fi diagnostics wiring", () => {
  it("is reachable from the rail next to Settings", () => {
    // The visitor arrives here while a stream is stuttering, so it has to be
    // one click from anywhere — a nested settings tab would hide it.
    const rail = readFileSync(
      new URL("./AppRail.tsx", import.meta.url),
      "utf8",
    );
    expect(rail).toContain('id: "wifi"');
    expect(rail).toContain('t("navigation.wifi")');
    // Typed into the rail union, the App page union and the palette union.
    expect(rail).toContain('| "wifi"');
  });

  it("can be opened from the command palette with network wordings", () => {
    const palette = readFileSync(new URL("../lib/commandPalette.ts", import.meta.url), "utf8");
    expect(palette).toContain('"captures" | "wifi" | "settings"');
    // Someone typing the symptom must find the page.
    expect(palette).toContain("bufferbloat");
    expect(palette).toContain("回線");
  });

  it("has copy for the label, the palette entry and the page title", () => {
    const locale = JSON.parse(
      readFileSync(new URL("../../../locales/ja.json", import.meta.url), "utf8"),
    ) as {
      navigation: Record<string, string>;
      commandPalette: { pages: Record<string, string> };
      wifiDiagnostics: { title: string };
    };
    expect(locale.navigation.wifi).toBeTruthy();
    expect(locale.commandPalette.pages.wifi).toBeTruthy();
    expect(locale.wifiDiagnostics.title).toBeTruthy();
  });
});

describe("probe behaviour under failure", () => {
  const source = readFileSync(
    new URL("./WifiDiagnosticsPage.tsx", import.meta.url),
    "utf8",
  );

  it("reads the Network Information field the API actually exposes", () => {
    // `navigator.connection.downlink` is the real field (Mbps). Reading
    // `downlinkMbps` off the raw object made the estimate look unavailable.
    expect(source).toContain("connection.downlink === \"number\"");
    expect(source).not.toContain("connection.downlinkMbps");
  });

  it("gives every latency probe a timeout and the run's abort signal", () => {
    // A stalled probe must not hang the run before the saturation streams are
    // aborted, and navigating away must cancel the fetch itself.
    expect(source).toContain("PROBE_TIMEOUT_MS");
    expect(source).toContain("timeout.abort()");
    expect(source).toMatch(/signal:\s*timeout\.signal/);
    expect(source).toContain("runControllerRef.current?.abort()");
  });

  it("reopens the saturation streams so the window stays loaded", () => {
    // On a fast link the server's per-response cap is reached in seconds; a run
    // that let the streams finish would probe an idle link and call it loaded.
    expect(source).toContain("holdStreams");
    expect(source).toMatch(/while \(!shouldStop\(\)[\s\S]{0,120}deadline\)/);
    expect(source).toContain("saturatedDuringProbes");
  });

  it("counts a zero-byte window as a stall instead of dropping it", () => {
    expect(source).toContain("mbps >= 0");
    expect(source).not.toContain("mbps > 0) windows.push");
  });

  it("admits when the probe's own pacing capped the throughput figure", () => {
    // A link faster than the probe measures the probe. Printing "300 Mbps" as if
    // it were the line's speed would be wrong; the page shows "≥" and says why.
    expect(source).toContain("isCeilingLimited");
    expect(source).toContain("diagnosticsThroughputCeilingMbps");
    expect(source).toContain('t("wifiDiagnostics.metrics.throughputCeiling"');
  });

  it("reports a throttled window as a lower bound, not as the link's speed", () => {
    // When the server cannot keep three streams open (budget, refusal), the
    // rate measured is what the throttle allowed — reporting it as the line's
    // speed would understate the bufferbloat the run is looking for.
    expect(source).toContain("coveredMs");
    expect(source).toContain("throttled: saturated.coveredMs < SATURATION_WINDOW_MS * 0.75");
    expect(source).toContain('t("wifiDiagnostics.metrics.throttled")');
  });

  it("does not hot-loop reconnects when a stream ends immediately", () => {
    // Reopening a refused stream in a tight loop would make the diagnostics run
    // the source of the load it is trying to measure.
    expect(source).toContain("if (performance.now() - openedAt < 500)");
    expect(source).toContain("await sleep(250);");
  });

  it("only reports UDP as blocked when reachability was actually proven", () => {
    expect(source).toContain("webrtc.hasServerReflexive");
    expect(source).toMatch(/hasServerReflexive\s*\?\s*webrtc\.hasUdp\s*:\s*"unknown"/);
  });
});

describe("a run that fails", () => {
  const source = readFileSync(
    new URL("./WifiDiagnosticsPage.tsx", import.meta.url),
    "utf8",
  );

  it("releases the running flag in a finally block", () => {
    // `runningRef` gates the start button. Without a `finally`, one thrown
    // fetch would leave the page permanently disabled — on exactly the unstable
    // links this page is for.
    const run = source.slice(source.indexOf("const runDiagnostics = useCallback"));
    const body = run.slice(0, run.indexOf("}, []);"));
    expect(body).toContain("} finally {");
    expect(body).toMatch(/finally \{\s*runningRef\.current = false;\s*\}/);
    // No path may set it false outside the single guarded exit.
    expect(body.match(/runningRef\.current = false/g)).toHaveLength(1);
  });

  it("keeps partial results and says the run did not finish", () => {
    expect(source).toContain("failed: true");
    expect(source).toContain('t("wifiDiagnostics.runFailed")');
    // The notice reuses the page's own warning style, which must exist again.
    const css = readFileSync(new URL("../styles.css", import.meta.url), "utf8");
    expect(css).toContain(".wifi-notice {");
    expect(css).toContain(".wifi-notice svg {");
  });
});
