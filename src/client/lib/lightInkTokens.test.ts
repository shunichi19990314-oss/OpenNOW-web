import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

/**
 * Secondary ink and semantic text colours in the light appearance.
 *
 * The reported screen was the login card's "restoring session" state. Three
 * separate things were unreadable there, all for the same reason: a colour was
 * chosen against the *shell* while the text sits on a *panel*.
 *
 *   - the provider label, the "読み込み中…" select and the footer used
 *     `--ink-muted`. `applyThemePack` writes that token as an inline style
 *     (55% ink), which beats every rule in `styles.css`, so the sheet could not
 *     rescue it. Measured 3.27:1 on the reported pack's panel.
 *   - the restore chip used a literal `#93c5fd`: 1.04:1, invisible.
 *   - the error banner used `--error` (`#f87171`): 2.6:1.
 *
 * The panel colour matters: panels are mixed 26% toward the pack's `mid`, so a
 * tinted pack does not give white. The reported pack measures rgb(186,191,204).
 */

const cssSource = readFileSync(fileURLToPath(new URL("../styles.css", import.meta.url)), "utf8");
const customization = readFileSync(
  fileURLToPath(new URL("./uiCustomization.ts", import.meta.url)),
  "utf8",
);

type Rgb = [number, number, number];

function channel(value: number): number {
  const v = value / 255;
  return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
}

function luminance([r, g, b]: Rgb): number {
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

function contrast(a: Rgb, b: Rgb): number {
  const la = luminance(a);
  const lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

/** `rgba(ink, alpha)` composited over an opaque background. */
function alphaOver(ink: Rgb, bg: Rgb, alpha: number): Rgb {
  return ink.map((value, index) => Math.round(value * alpha + bg[index] * (1 - alpha))) as Rgb;
}

const INK: Rgb = [17, 24, 39]; // --ink in the light appearance
/** The panel of the reported theme pack (measured from the screenshot). */
const TINTED_PANEL: Rgb = [186, 191, 204];
/** Panel of the default light appearance. */
const PLAIN_PANEL: Rgb = [245, 247, 250];
const AA_BODY = 4.5;

describe("secondary ink tokens", () => {
  const lightMuted = Number(/"--ink-muted",\s*withAlpha\(ink,\s*light \?\s*([\d.]+)/.exec(customization)?.[1]);
  const lightSoft = Number(/"--ink-soft",\s*withAlpha\(ink,\s*light \?\s*([\d.]+)/.exec(customization)?.[1]);

  it("declares light alphas high enough for a tinted panel", () => {
    expect(lightMuted).toBeGreaterThanOrEqual(0.7);
    expect(lightSoft).toBeGreaterThanOrEqual(0.7);
  });

  it("clears 4.5:1 for muted text on the tinted panel that was reported", () => {
    const muted = alphaOver(INK, TINTED_PANEL, lightMuted);
    expect(contrast(muted, TINTED_PANEL)).toBeGreaterThanOrEqual(AA_BODY);
  });

  it("clears 4.5:1 for muted text on the plain panel too", () => {
    const muted = alphaOver(INK, PLAIN_PANEL, lightMuted);
    expect(contrast(muted, PLAIN_PANEL)).toBeGreaterThanOrEqual(AA_BODY);
  });

  it("documents the regression: the old 55% value failed", () => {
    // 3.27:1 — under the body floor, which is exactly what was reported.
    expect(contrast(alphaOver(INK, TINTED_PANEL, 0.55), TINTED_PANEL)).toBeLessThan(AA_BODY);
  });

  it("keeps the muted tier distinguishable from the primary ink", () => {
    // Lifting the alpha must not turn secondary text into primary text.
    const muted = alphaOver(INK, PLAIN_PANEL, lightMuted);
    expect(contrast(muted, PLAIN_PANEL)).toBeLessThan(contrast(INK, PLAIN_PANEL));
  });

  it("leaves the dark appearance untouched", () => {
    expect(customization).toContain('"--ink-muted", withAlpha(ink, light ? 0.72 : 0.5)');
    expect(customization).toContain('"--ink-soft", withAlpha(ink, light ? 0.78 : 0.68)');
  });
});

describe("semantic text colours", () => {
  function token(name: string, scope: "root" | "light"): string {
    const body = scope === "root"
      ? /:root \{([\s\S]*?)\n\}/.exec(cssSource)?.[1] ?? ""
      : /\[data-theme="light"\] \{([\s\S]*?)\n\}/.exec(cssSource)?.[1] ?? "";
    return new RegExp(`${name}:\\s*(#[0-9a-fA-F]{6})`).exec(body)?.[1] ?? "";
  }

  function rgb(hex: string): Rgb {
    return [1, 3, 5].map((index) => Number.parseInt(hex.slice(index, index + 2), 16)) as Rgb;
  }

  it("re-points info / error / warning text for the light appearance", () => {
    expect(token("--info-ink", "root")).not.toBe(token("--info-ink", "light"));
    expect(token("--error-ink", "root")).not.toBe(token("--error-ink", "light"));
  });

  for (const name of ["--info-ink", "--error-ink"] as const) {
    it(`${name} clears 4.5:1 on both panels in light mode`, () => {
      const colour = rgb(token(name, "light"));
      expect(contrast(colour, PLAIN_PANEL)).toBeGreaterThanOrEqual(AA_BODY);
      expect(contrast(colour, TINTED_PANEL)).toBeGreaterThanOrEqual(AA_BODY);
    });
  }

  it("the login status chip uses the token, not a pale literal", () => {
    const rule = /\.login-status \{([^}]*)\}/.exec(cssSource)?.[1] ?? "";
    expect(rule).toContain("var(--info-ink)");
    expect(rule).not.toContain("#93c5fd");
  });

  it("sentence-length error copy uses the ink token", () => {
    for (const selector of [".login-error", ".settings-input-hint", ".collection-dialog-error"]) {
      const rule = new RegExp(`\\${selector} \\{([^}]*)\\}`).exec(cssSource)?.[1] ?? "";
      expect(rule).toContain("var(--error-ink)");
    }
  });
});
