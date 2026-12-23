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
