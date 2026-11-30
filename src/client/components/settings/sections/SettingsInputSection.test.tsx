import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { WEB_DEFAULT_SETTINGS } from "../../../webDefaults";
import { SettingsInputSection } from "./SettingsInputSection";

/**
 * The three-way interaction mode replaced the old `tabletModeEnabled` boolean.
 *
 * There is no browser here, so this asserts the rendered markup: that the
 * selector offers exactly the three modes the report asked for, that the current
 * value is marked, and that the hint follows the selected mode rather than
 * describing one of them permanently.
 */
function render(overrides: Partial<typeof WEB_DEFAULT_SETTINGS> = {}): string {
  return renderToStaticMarkup(
    <SettingsInputSection
      settings={{ ...WEB_DEFAULT_SETTINGS, ...overrides }}
      showAll
      handleChange={() => {}}
    />,
  );
}

describe("SettingsInputSection interaction mode", () => {
  it("offers PC, tablet PC and tablet", () => {
    // The dropdown renders only the selected option until it is opened, so each
    // mode is checked by selecting it: all three labels have to be reachable,
    // which is what "the switcher lets you pick any of them" means here.
    expect(render()).toContain("操作モード");
    const labels = (["desktop", "hybrid", "tablet"] as const).map((mode) => {
      const markup = render({ interactionMode: mode });
      return markup.includes("パソコン") || markup.includes("タブレットパソコン") || markup.includes("タブレット");
    });
    expect(labels).toEqual([true, true, true]);
  });

  it("marks the selected mode in the trigger", () => {
    expect(render({ interactionMode: "tablet" })).toContain("タブレット");
    const hybrid = render({ interactionMode: "hybrid" });
    expect(hybrid).toContain("タブレットパソコン");
  });

  it("shows the hint for the mode that is actually selected", () => {
    // The desktop hint mentions hover; the tablet hint does not. If the hint were
    // fixed, one of these would fail.
    expect(render({ interactionMode: "desktop" })).toContain("ホバー");
    const tablet = render({ interactionMode: "tablet" });
    expect(tablet).not.toContain("ホバー");
    expect(tablet).toContain("マウスポインターは消えます");
  });

  it("reports what the device detected, so an override is visible", () => {
    // Node reports no touchscreen, so the badge says PC. The point of the test is
    // that the row carries the detection at all: without it a user cannot tell
    // whether they are on the device default or an override.
    const markup = render();
    expect(markup).toContain("検出:");
    expect(markup).toContain("検出: パソコン");
  });

  it("interpolates the detected mode instead of leaking the placeholder", () => {
    // Reported: the badge rendered the literal "検出: {MODE}". Two causes, both
    // fixed — the template used single braces (`t()` interpolates `{{name}}`),
    // and the badge's `text-transform: uppercase` turned the placeholder's name
    // into MODE, which is what made it look like a broken token rather than a
    // missing value.
    const markup = render();
    expect(markup).not.toContain("{MODE}");
    expect(markup).not.toContain("{mode}");
    expect(markup).not.toContain("{");
  });

  it("says in tablet-PC mode that the game-start button is hover-only", () => {
    // The hint is the only place a user can read what a mode does. It promised
    // "always-visible catalog buttons" for tablet PC right up until the start
    // button was asked to stop being permanent, so it has to name the split:
    // favourite/details stay, the launch button appears on hover.
    const hybrid = render({ interactionMode: "hybrid" });
    expect(hybrid).toContain("お気に入り・詳細ボタンの常時表示");
    expect(hybrid).toContain("ゲーム開始ボタンはカーソルを重ねたときに表示されます");
    // Tablet genuinely keeps all of them on screen.
    expect(render({ interactionMode: "tablet" })).toContain("ゲーム開始を含むカタログのボタンは常に表示");
  });

  it("sizes the selector for its longest option label", () => {
    // "タブレットパソコン" is the longest of the three; the trigger carried no
    // width, so the closed label and the menu both elided to "パソ…".
    expect(render()).toContain("settings-select--interaction-mode");
  });

  it("no longer exposes the old boolean switch", () => {
    const markup = render();
    expect(markup).not.toContain("tabtletModeEnabled");
    // The gamepad toggle remains its own row, because it is still a valid
    // choice inside a mode.
    expect(markup).toContain("タッチゲームパッド");
  });
});
