import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import postcss, { type Rule } from "postcss";
import { describe, expect, it } from "vitest";

import ja from "../../locales/ja.json";

/**
 * Two defects from the settings screenshot of the interaction-mode row.
 *
 * 1. The detected-mode badge rendered the literal `検出: {MODE}`.
 * 2. The dropdown showed `パソ…` / `タブレッ…` — the option labels were elided
 *    inside a menu that had been sized to the trigger.
 *
 * Neither is visible from a unit test of the component alone, so the CSS is
 * asserted here and the interpolation in `SettingsInputSection.test.tsx`.
 */

const cssPath = fileURLToPath(new URL("./styles.css", import.meta.url));
const root = postcss.parse(readFileSync(cssPath, "utf8"));

/** Declarations for one selector, including selectors in a comma list. */
function declarations(selector: string): Map<string, string> {
  const map = new Map<string, string>();
  root.walkRules((rule: Rule) => {
    const selectors = rule.selector
      .split(",")
      .map((part) => part.replace(/\s+/g, " ").trim());
    if (!selectors.includes(selector)) return;
    rule.walkDecls((decl) => {
      map.set(decl.prop, decl.value.trim());
    });
  });
  return map;
}

describe("settings badge casing", () => {
  it("does not upper-case every badge", () => {
    // `text-transform: uppercase` on the base class mangled Japanese ("ベータ")
    // and turned a rendered value into "検出: {MODE}", which reads as a broken
    // placeholder rather than the mode it is reporting.
    expect(declarations(".settings-inline-badge").has("text-transform")).toBe(false);
  });

  it("still upper-cases the Latin status badges", () => {
    // GPU / CPU / Beta are acronyms; their casing is deliberate.
    expect(declarations(".settings-inline-badge--beta").get("text-transform")).toBe("uppercase");
    expect(declarations(".settings-inline-badge--codec").get("text-transform")).toBe("uppercase");
  });

  it("keeps the detected-mode label out of the upper-casing paths", () => {
    // The mode badge has no modifier class, so it now inherits no transform.
    const base = declarations(".settings-inline-badge");
    expect(base.has("text-transform")).toBe(false);
    // And the Japanese text it renders contains no Latin placeholder.
    expect(ja.settings.input.interactionModeDetected).not.toContain("{MODE}");
  });
});

describe("settings dropdown sizing", () => {
  it("sizes the interaction-mode trigger for its longest label", () => {
    // The reported symptom: "パソ…" and "タブレッ…". The menu is `min-width:
    // 100%` of the trigger, and the trigger was sized by its grid column — with
    // the short default value that column was too narrow for
    // "タブレットパソコン". The trigger is widened rather than the menu being
    // allowed to overflow the panel.
    const trigger = declarations(".settings-select--interaction-mode");
    expect(trigger.get("min-width")).toBe("min(190px, 100%)");
  });

  it("does not let the menu grow past the settings panel", () => {
    // A `max-content` menu would fix the elision by overflowing the panel edge,
    // which is a worse bug. The menu stays tied to its trigger.
    const menu = declarations(".select-dropdown__menu");
    expect(menu.get("width")).toBeUndefined();
    expect(menu.get("min-width")).toBe("100%");
  });

  it("never elides an option label", () => {
    const optionLabel = declarations(".select-dropdown__option .select-dropdown__option-label");
    expect(optionLabel.get("overflow")).toBe("visible");
    expect(optionLabel.get("text-overflow")).toBe("clip");
  });

  it("keeps the closed trigger truncating, so a long value cannot break the row", () => {
    // The shared rule still exists for the trigger's own value span; only the
    // in-menu option label is exempted.
    expect(declarations(".select-dropdown__value").get("text-overflow")).toBe("ellipsis");
  });
});
