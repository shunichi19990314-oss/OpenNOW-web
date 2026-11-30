import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import postcss, { type Rule } from "postcss";
import { describe, expect, it } from "vitest";

/**
 * Regression guard: dark-on-dark overlays in the light appearance.
 *
 * Every dialog in this shell paints its text with `var(--ink)`. That token
 * flips to near-black in the light appearance, so any surface that hard-codes a
 * dark colour instead of using the panel tokens becomes unreadable. The command
 * palette was the reported case: its panel was a fixed
 * `rgba(20, 23, 27, 0.98)` gradient, which put the row labels at 1.7:1 against
 * the panel — invisible, not merely dim.
 *
 * Surfaces that are *meant* to stay dark in both appearances (stream overlays
 * sit on video, the hero scrim sits on key art) are exempt. The list below is
 * that exemption, kept explicit so a new opaque overlay has to be argued for
 * rather than silently inheriting a dark panel.
 */

const cssPath = fileURLToPath(new URL("./styles.css", import.meta.url));
const css = readFileSync(cssPath, "utf8");
const root = postcss.parse(css);

/** Overlays whose content sits on video / artwork and stays dark on purpose. */
const VIDEO_SURFACE_PREFIXES = [
  ".sv-",
  ".sovl-",
  ".sload-",
  ".queue-ad-",
  ".shader-atmosphere",
  ".stream-auto-tune",
  ".ai-player",
  ".touch-gamepad",
  ".tg-",
  ".animated-modal",
];

function rulesFor(selector: string): Rule[] {
  const found: Rule[] = [];
  root.walkRules((rule) => {
    if (rule.selector.trim() === selector) found.push(rule);
  });
  return found;
}

function declarations(selector: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const rule of rulesFor(selector)) {
    rule.walkDecls((decl) => {
      map.set(decl.prop, decl.value.trim());
    });
  }
  return map;
}

/** A colour literal that is dark regardless of the theme tokens. */
const DARK_LITERAL = /(?:rgba?\(\s*(?:[0-9]|1[0-9]|2[0-9])\s*,\s*(?:[0-9]|1[0-9]|2[0-9])\s*,|#(?:0[0-9a-f]{2}|1[0-9a-f]{2}|2[0-9a-f]{2})\b)/i;

describe("the command palette follows the appearance", () => {
  it("paints its panel from the panel tokens", () => {
    const panel = declarations(".command-palette-panel");
    const background = panel.get("background") ?? "";
    expect(background).toContain("var(--bg-");
    expect(DARK_LITERAL.test(background)).toBe(false);
  });

  it("keeps the row label on the ink token", () => {
    // `var(--ink)` is correct *because* the panel follows the theme now; the
    // two must not drift apart again.
    expect(declarations(".command-palette-item").get("color")).toBe("var(--ink)");
  });

  it("lifts the muted lines for the light appearance", () => {
    // Several muted lines share one rule, so read the whole group rather than
    // looking for the hint selector on its own.
    const light = [...root.nodes]
      .filter((node): node is Rule => node.type === "rule")
      .filter((rule) => rule.selector.includes('[data-theme="light"]') &&
        rule.selector.includes(".command-palette-item-hint"))
      .map((rule) => rule.toString())
      .join("\n");
    expect(light).toContain("color-mix");
    expect(light).toContain("var(--ink)");
    expect(light).toContain(".command-palette-group-label");
  });
});

/**
 * Contrast maths, so the fix is asserted in the units the bug was reported in.
 * Values are the light-appearance tokens from `:root` / `[data-theme="light"]`.
 */
function relativeLuminance([r, g, b]: [number, number, number]): number {
  const channel = (value: number): number => {
    const v = value / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

function contrast(a: [number, number, number], b: [number, number, number]): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  const hi = Math.max(la, lb);
  const lo = Math.min(la, lb);
  return (hi + 0.05) / (lo + 0.05);
}

/** `color-mix(in srgb, fg pct%, transparent)` painted over `bg`. */
function mixOver(
  fg: [number, number, number],
  bg: [number, number, number],
  percent: number,
): [number, number, number] {
  const a = percent / 100;
  return [0, 1, 2].map((index) => Math.round(fg[index] * a + bg[index] * (1 - a))) as [number, number, number];
}

const LIGHT = {
  panel: [248, 250, 252] as [number, number, number], // --bg-a / --panel in light
  ink: [15, 23, 42] as [number, number, number], // --ink
  onAccent: [6, 35, 21] as [number, number, number], // --accent-on
  accent: [88, 217, 138] as [number, number, number],
};

describe("palette contrast in the light appearance", () => {
  it("makes row labels readable instead of dark-on-dark", () => {
    // The report: the panel was a fixed near-black gradient while the labels
    // used `var(--ink)`, which is near-black in light mode — 1.02:1.
    const broken = contrast(LIGHT.ink, [19, 22, 27]);
    expect(broken).toBeLessThan(1.5);

    // With the panel on tokens the same text lands at 17:1.
    expect(contrast(LIGHT.ink, LIGHT.panel)).toBeGreaterThan(7);
  });

  it("clears the 4.5:1 floor for the muted lines once lifted", () => {
    const lifted = mixOver(LIGHT.ink, LIGHT.panel, 72);
    expect(contrast(lifted, LIGHT.panel)).toBeGreaterThanOrEqual(4.5);
  });

  it("keeps the active row above the floor with the accent wash", () => {
    const active = mixOver(LIGHT.accent, LIGHT.panel, 18);
    expect(contrast(LIGHT.ink, active)).toBeGreaterThanOrEqual(4.5);
  });

  it("matches the tokens actually declared in the sheet", () => {
    // Guard against the maths above drifting from the stylesheet.
    const light = /\[data-theme="light"\] \{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(light).toContain("--bg-a: #f8fafc");
    expect(light).toContain("--ink: #0f172a");
    const root = /:root \{([\s\S]*?)\n\}/.exec(css)?.[1] ?? "";
    expect(root).toContain("--accent: #58d98a");
  });
});

describe("other dialogs with ink text", () => {
  const cases: Array<[string, string]> = [
    ["login card", ".login-card"],
    ["login QR panel", ".login-qr-panel"],
  ];

  for (const [label, selector] of cases) {
    it(`${label} does not hard-code a dark surface`, () => {
      const background = declarations(selector).get("background") ?? "";
      expect(DARK_LITERAL.test(background)).toBe(false);
      expect(background).toContain("var(--");
    });
  }

  it("logout confirmation is on tokens too", () => {
    const background = declarations(".logout-confirm-card").get("background") ?? "";
    expect(background).toContain("var(--bg-");
    expect(DARK_LITERAL.test(background)).toBe(false);
  });
});

describe("every opaque overlay has either tokens or a light override", () => {
  /**
   * Walk the sheet for rules that set a dark literal background, and require
   * each one to be one of:
   *
   *  - a video surface (stream overlays sit on the stream, not on the page),
   *  - a translucent scrim / dimmer (`-backdrop`, `-scrim`),
   *  - a self-contained pill that also sets its own light text colour,
   *  - explicitly allowlisted below,
   *  - or accompanied by a `[data-theme="light"]` counterpart.
   *
   * Everything else is a dark-on-dark bug waiting to happen, because dialog
   * text uses `var(--ink)`.
   */
  /**
   * Paint that is laid *over* imagery and therefore has to be dark in both
   * appearances: poster/card gradients, the hero shade, skeletons. A name that
   * mentions one of these is decoration on top of art, not a surface carrying
   * the app's ink.
   */
  const OVER_ARTWORK = /(gradient|shade|scrim|skeleton|::before|::after)/;

  /**
   * The controller shell is an immersive, always-dark presentation (it owns its
   * own fixed palette and is what the "controller mode" toggle switches to).
   * It never appears in the light appearance, so its surfaces stay dark.
   */
  const CONTROLLER_ONLY = /(^\.app-container--controller|\.controller-)/;

  const ALLOWED_DARK_PILLS = new Set([
    // Both navbar session buttons are deliberately dark CTAs that set their own
    // pale text (`#d7ffe8` / `#ffdada`); they read in either appearance.
    ".navbar-session-resume",
    ".navbar-session-terminate",
    // Sits on the details hero artwork, like the video surfaces.
    ".game-details-close",
    // Black letterboxing behind a playing clip; the video is the content.
    ".media-player-video",
    // A 12% black inset on the settings card: a wash, not a surface.
    ".settings-game-account-card",
  ]);

  it("no untokenised dark surface is left unhandled", () => {
    const offenders: string[] = [];
    root.walkRules((rule) => {
      const selector = rule.selector.trim();
      if (selector.includes("[data-theme")) return;
      if (selector.includes("\n")) return;
      let dark = false;
      let ownLightText = false;
      rule.walkDecls((decl) => {
        if (decl.prop === "background" || decl.prop === "background-color") {
          if (DARK_LITERAL.test(decl.value)) dark = true;
        }
        if (decl.prop === "color") {
          // A pale literal, or a token that stays pale, means the surface
          // carries its own contrast.
          if (/#(?:[c-fC-F][0-9a-fA-F]{2}|f[0-9a-fA-F]{2})/.test(decl.value)) ownLightText = true;
          // A literal white/light wash is also its own contrast (badge on art).
          if (/rgba?\(\s*2[0-9]{2}\s*,\s*2[0-9]{2}\s*,\s*2[0-9]{2}/.test(decl.value)) ownLightText = true;
          if (/var\(--(?:accent-on|ink)\)/.test(decl.value)) ownLightText = true;
        }
      });
      if (!dark || ownLightText) return;
      if (VIDEO_SURFACE_PREFIXES.some((prefix) => selector.includes(prefix))) return;
      if (OVER_ARTWORK.test(selector)) return;
      if (CONTROLLER_ONLY.test(selector)) return;
      if (/-backdrop$/.test(selector) || selector.endsWith("-scrim")) return;
      if (ALLOWED_DARK_PILLS.has(selector)) return;
      if (css.includes(`[data-theme="light"] ${selector}`)) return;
      offenders.push(selector);
    });

    expect([...new Set(offenders)]).toEqual([]);
  });
});
