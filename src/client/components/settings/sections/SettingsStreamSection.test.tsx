import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

import { getRegionPingQuality, SettingsStreamSection } from "./SettingsStreamSection";

import type { Settings, StreamRegion } from "@shared/gfn";

import { WEB_DEFAULT_SETTINGS } from "../../../webDefaults";
import ja from "../../../../../locales/ja.json";

const REGIONS: StreamRegion[] = [
  { name: "Japan", url: "https://jp.example.invalid/" },
  { name: "Quebec (Canada)", url: "https://qc.example.invalid/" },
];

function settings(overrides: Partial<Settings> = {}): Settings {
  return { ...WEB_DEFAULT_SETTINGS, ...overrides };
}

function render(target: Settings): string {
  return renderToStaticMarkup(
    <SettingsStreamSection
      settings={target}
      regions={REGIONS}
      showAll={false}
      showStreamRegion
      showStreamVideo={false}
      showStreamCodecDiagnostics={false}
      handleChange={() => {}}
      codecResults={null}
      codecTesting={false}
      onRunCodecTest={async () => {}}
      entitledResolutions={[]}
      subscriptionInfoLoaded={false}
      subscriptionLoading={false}
    />,
  );
}

/**
 * The region selector's trigger used to centre its label (buttons default to
 * `text-align: center` and nothing overrode it), wrap every ping in a filled
 * red/yellow/green pill, and badge the best region with a hardcoded purple
 * gradient. These tests pin the trigger contract the redesign relies on; the
 * ping bands themselves are unit-tested below because the open dropdown needs
 * real DOM interaction, which this suite deliberately avoids.
 */
describe("settings › stream › region selector", () => {
  it("shows the auto(best) label in the trigger when no region is pinned", () => {
    const markup = render(settings({ region: "" }));
    expect(markup).toContain(ja.settings.region.autoBest);
    expect(markup).toContain("region-selected-name");
    expect(markup).toContain('aria-expanded="false"');
  });

  it("shows the pinned region name instead of the auto label", () => {
    const markup = render(settings({ region: REGIONS[1].url }));
    expect(markup).toContain("Quebec (Canada)");
    expect(markup).not.toContain(ja.settings.region.autoBest);
  });

  it("does not render the legacy filled ping pills or gradient badge classes", () => {
    const markup = render(settings({ region: REGIONS[0].url }));
    expect(markup).not.toContain("region-selected-ping");
    expect(markup).not.toContain("region-ping-value"); // no ping data in static render
    expect(markup).not.toContain("region-best-badge");
  });
});

describe("settings › stream › video group", () => {
  function renderVideo(target: Settings): string {
    return renderToStaticMarkup(
      <SettingsStreamSection
        settings={target}
        regions={REGIONS}
        showAll={false}
        showStreamRegion={false}
        showStreamVideo
        showStreamCodecDiagnostics={false}
        handleChange={() => {}}
        codecResults={null}
        codecTesting={false}
        onRunCodecTest={async () => {}}
        entitledResolutions={[]}
        subscriptionInfoLoaded={false}
        subscriptionLoading={false}
      />,
    );
  }

  it("exposes the Cloud G-Sync request toggle next to L4S", () => {
    // enableCloudGsync is consumed by the session builder / server feature
    // negotiation but had no row in the web UI — only a backup-file edit
    // could flip it. It now sits with its L4S sibling in the Video group.
    const markup = renderVideo(settings());
    expect(markup).toContain(ja.settings.video.cloudGsync);
    expect(markup).toContain(ja.settings.video.cloudGsyncHint);
    expect(markup).toContain(ja.settings.video.experimentalL4SRequest);
  });

  it("follows the stored Cloud G-Sync value", () => {
    const markup = renderVideo(settings({ enableCloudGsync: true }));
    expect(markup).toContain('checked=""');
  });

  it("shows the adaptive-bitrate row exactly once, in the Video group", () => {
    // The row used to live in the Region group; it now sits with the bitrate
    // slider it modulates. Region-only rendering must not duplicate it.
    const both = renderToStaticMarkup(
      <SettingsStreamSection
        settings={settings()}
        regions={REGIONS}
        showAll={false}
        showStreamRegion
        showStreamVideo
        showStreamCodecDiagnostics={false}
        handleChange={() => {}}
        codecResults={null}
        codecTesting={false}
        onRunCodecTest={async () => {}}
        entitledResolutions={[]}
        subscriptionInfoLoaded={false}
        subscriptionLoading={false}
      />,
    );
    expect(both.split(ja.settings.adaptiveBitrate).length - 1).toBe(1);
    expect(renderVideo(settings())).toContain(ja.settings.adaptiveBitrate);
    expect(render(settings())).not.toContain(ja.settings.adaptiveBitrate);
  });
});

describe("settings › stream › region ping quality bands", () => {
  // Latency is a full HTTPS fetch (DNS + TLS + first byte), so a domestic
  // region reads ~100ms. The old <=50/<=100 bands labelled even the best
  // region "poor" and painted every row red.
  it("treats a domestic ~100ms fetch as good", () => {
    expect(getRegionPingQuality(1)).toBe("good");
    expect(getRegionPingQuality(100)).toBe("good");
  });

  it("treats mid-range latency as medium", () => {
    expect(getRegionPingQuality(101)).toBe("medium");
    expect(getRegionPingQuality(200)).toBe("medium");
  });

  it("treats cross-continent latency as poor", () => {
    expect(getRegionPingQuality(201)).toBe("poor");
    expect(getRegionPingQuality(419)).toBe("poor");
  });
});
