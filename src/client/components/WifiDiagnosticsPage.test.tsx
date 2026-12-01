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
    expect(palette).toContain('"friends" | "wifi" | "settings"');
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
