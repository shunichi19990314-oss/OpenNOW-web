import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

import { SettingsInterfaceSection } from "./SettingsInterfaceSection";

import type { Settings } from "@shared/gfn";

import { WEB_DEFAULT_SETTINGS } from "../../../webDefaults";
import ja from "../../../../../locales/ja.json";

function settings(overrides: Partial<Settings> = {}): Settings {
  return { ...WEB_DEFAULT_SETTINGS, ...overrides };
}

function render(target: Settings, highlighted?: ReadonlySet<string>): string {
  return renderToStaticMarkup(
    <SettingsInterfaceSection
      settings={target}
      showAll={false}
      handleChange={() => {}}
      onSaved={() => {}}
      highlightedSettingKeys={highlighted}
    />,
  );
}

/**
 * The Interface page used to be one long "Appearance" list mixing app chrome,
 * stream-overlay behaviour and the session-timer cluster. It now splits into
 * three labelled groups; these tests pin that grouping and the accent-picker
 * gating (picking a colour while the override was off silently did nothing).
 */
describe("settings › interface › grouping", () => {
  it("renders the three groups with their own headings", () => {
    const markup = render(settings());
    expect(markup).toContain(ja.settings.interface.appearance);
    expect(markup).toContain(ja.settings.interface.streamDisplay);
    expect(markup).toContain(ja.settings.interface.sessionTimer);
  });

  it("keeps appearance controls out of the stream-display group", () => {
    const markup = render(settings());
    const streamDisplay = markup.indexOf(ja.settings.interface.streamDisplay);
    const sessionTimer = markup.indexOf(ja.settings.interface.sessionTimer);
    // Stream-overlay toggles sit between the two new headings.
    expect(markup.indexOf(ja.settings.interface.hideStreamOverlayButtons)).toBeGreaterThan(streamDisplay);
    expect(markup.indexOf(ja.settings.interface.hideStreamOverlayButtons)).toBeLessThan(sessionTimer);
    // Poster size is a library-display (appearance) control, before both.
    expect(markup.indexOf(ja.settings.interface.posterSize)).toBeLessThan(streamDisplay);
  });

  it("rings the row the settings search matched", () => {
    const markup = render(settings(), new Set(["settings.interface.posterSize"]));
    expect(markup).toContain("settings-row--matched");
    const plain = render(settings());
    expect(plain).not.toContain("settings-row--matched");
  });
});

describe("settings › interface › accent color", () => {
  it("disables the accent picker while the theme-pack override is off", () => {
    const markup = render(settings({ themeAccentOverride: false }));
    expect(markup).toContain("disabled=");
  });

  it("enables the accent picker once the override is on", () => {
    const markup = render(settings({ themeAccentOverride: true }));
    // The picker trigger is the only settings-dropdown-selected button whose
    // wrapping row carries the accent-colour label; other disabled controls
    // (none by default in this section) must not leak into the assertion.
    const accentRow = markup.slice(markup.indexOf(ja.settings.interface.accentColor));
    const trigger = accentRow.slice(0, accentRow.indexOf("</button>"));
    expect(trigger).not.toContain("disabled=");
  });
});
