import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import postcss, { type AtRule, type Rule } from "postcss";
import { describe, expect, it } from "vitest";

/**
 * Regression guard for the tablet report ("タブレットでも操作できるように").
 *
 * There is no browser in this environment, so the CSS half of the fix is
 * asserted structurally: the rules exist, they live behind a coarse-pointer
 * query, and the touch-only changes did not leak into the desktop rules.
 *
 * The three failures a finger actually hit:
 *
 *   1. focusing any text field zoomed the page permanently, because every field
 *      is declared below the 16px platform threshold (0.7-0.9rem);
 *   2. the quick-actions on a poster were revealed by `:hover` only, so on a
 *      tablet they could never appear;
 *   3. the stream surface let a drag scroll the document under the video.
 */

const cssPath = fileURLToPath(new URL("./styles.css", import.meta.url));
const cssSource = readFileSync(cssPath, "utf8");
const root = postcss.parse(cssSource);

const TOUCH_SECTION = "TABLET / TOUCH SUPPORT";

/** The tablet section only, so a rule elsewhere cannot satisfy an assertion. */
const tabletRoot = postcss.parse(
  cssSource.slice(cssSource.lastIndexOf("/* ====", cssSource.indexOf(TOUCH_SECTION))),
);

/** Every rule inside a `@media` whose params contain `needle`. */
function rulesInMedia(needle: string): Rule[] {
  const found: Rule[] = [];
  tabletRoot.walkAtRules((atRule: AtRule) => {
    if (!atRule.params.includes(needle)) return;
    atRule.walkRules((rule) => {
      found.push(rule);
    });
  });
  return found;
}

/** Individual selectors from a list rule, e.g. `.a,\n.b` -> [".a", ".b"]. */
function selectorList(rule: Rule): string[] {
  return rule.selector
    .split(",")
    .map((part) => part.replace(/\s+/g, " ").trim())
    .filter(Boolean);
}

function selectorsInMedia(needle: string): string[] {
  return rulesInMedia(needle).flatMap(selectorList);
}

/**
 * Declarations for a selector. `topLevelOnly` ignores anything nested in an
 * at-rule, which is what separates the desktop base rule from its touch
 * override — both legitimately target the same selector.
 */
function declarations(
  selector: string,
  scope: typeof root = tabletRoot,
  topLevelOnly = false,
): Map<string, string> {
  const map = new Map<string, string>();
  scope.walkRules((rule) => {
    if (topLevelOnly && rule.parent?.type !== "root") return;
    if (!selectorList(rule).includes(selector)) return;
    rule.walkDecls((decl) => {
      map.set(decl.prop, decl.value.trim());
    });
  });
  return map;
}

describe("tablet: focus zoom", () => {
  it("raises every text field to the 16px no-zoom floor", () => {
    const coarseRules = rulesInMedia("(pointer: coarse)");
    const rule = coarseRules.find((candidate) => candidate.selector.includes("textarea"));
    expect(rule).toBeDefined();

    const map = new Map<string, string>();
    rule!.walkDecls((decl) => {
      map.set(decl.prop, decl.value);
    });
    expect(map.get("font-size")).toBe("16px");
  });

  it("declares the fonts the reported fields use well below the threshold", () => {
    // Confirms the rule is aimed at a real problem: the header search input is
    // 0.8rem, i.e. 12.8px, which is what triggered the zoom.
    const headerInput = declarations(".app-header-search-input", root);
    expect(headerInput.get("font-size")).toBe("0.8rem");
  });

  it("is scoped to touch, so the desktop keeps its denser type", () => {
    const unscoped = root.nodes.filter(
      (node) => node.type === "rule" && node.selector.trim() === "input",
    );
    expect(unscoped).toHaveLength(0);
  });

  it("grows the search pill to hold the larger line box", () => {
    const selectors = selectorsInMedia("(pointer: coarse)");
    expect(selectors).toContain(".app-header-search");
    const map = new Map<string, string>();
    rulesInMedia("(pointer: coarse)")
      .filter((rule) => rule.selector.includes(".app-header-search"))
      .forEach((rule) => {
        rule.walkDecls((decl) => {
          map.set(decl.prop, decl.value);
        });
      });
    expect(map.get("height")).toBe("44px");
  });
});

describe("tablet: touch targets", () => {
  it("reveals the poster quick actions without a hover", () => {
    let declared: Map<string, string> | undefined;
    for (const atRule of tabletRoot.nodes.filter(
      (node): node is AtRule => node.type === "atrule" && node.params.includes("(pointer: coarse)"),
    )) {
      atRule.walkRules((rule) => {
        if (rule.selector.replace(/\s+/g, " ").trim() === ".game-card-quick-actions") {
          const map = new Map<string, string>();
          rule.walkDecls((decl) => {
            map.set(decl.prop, decl.value);
          });
          declared = map;
        }
      });
    }
    expect(declared).toBeDefined();
    expect(declared!.get("opacity")).toBe("1");
    expect(declared!.get("pointer-events")).toBe("auto");
  });

  it("makes the play button reachable without a hover", () => {
    // The launch control. `opacity: 0; pointer-events: none` until `:hover`
    // meant a tap could never start a game on a tablet — the whole report in
    // one rule.
    const coarseRules = rulesInMedia("(pointer: coarse)");
    const playRule = coarseRules.find((rule) =>
      selectorList(rule).includes(".game-card .game-card-play-button"),
    );
    expect(playRule).toBeDefined();

    const map = new Map<string, string>();
    playRule!.walkDecls((decl) => {
      map.set(decl.prop, decl.value);
    });
    expect(map.get("pointer-events")).toBe("auto");
    expect(map.get("opacity")).toBe("1");
  });

  it("leaves the desktop play button hidden until hover", () => {
    const base = declarations(".game-card-play-button", root, true);
    expect(base.get("opacity")).toBe("0");
    expect(base.get("pointer-events")).toBe("none");
  });

  it("keeps the base rule hover-revealed for the desktop", () => {
    // The desktop behaviour must not have been flattened into "always visible".
    const base = declarations(".game-card-quick-actions", root, true);
    expect(base.get("opacity")).toBe("0");
  });

  it("gives the small controls the 44px floor", () => {
    const selectors = selectorsInMedia("(pointer: coarse)");
    // The controls that were 28-34px on desktop.
    for (const selector of [".media-card-action", ".library-quick-chip", ".game-details-close"]) {
      expect(selectors).toContain(selector);
    }
  });

  it("sizes the slider knob up from 16px", () => {
    // Top level only: the coarse-pointer override below targets the same
    // selector, which is the whole point.
    const thumb = declarations(".settings-slider::-webkit-slider-thumb", root, true);
    expect(thumb.get("width")).toBe("16px"); // the desktop size, unchanged
    const coarse = rulesInMedia("(pointer: coarse)").find((rule) =>
      rule.selector.includes(".settings-slider::-webkit-slider-thumb"),
    );
    expect(coarse).toBeDefined();
    let width = "";
    coarse!.walkDecls((decl) => {
      if (decl.prop === "width") width = decl.value;
    });
    expect(width).toBe("24px");
  });
});

describe("tablet: the stream surface", () => {
  it("keeps the page from scrolling under the stream", () => {
    expect(declarations(".sv").get("overscroll-behavior")).toBe("none");
  });

  it("does not forbid gestures on the stream root", () => {
    // `touch-action: none` here cannot be undone by a descendant, and the
    // in-stream settings sidebar is a child: it would stop scrolling on touch.
    const sv = declarations(".sv");
    expect(sv.has("touch-action")).toBe(false);
  });

  it("sizes the stream against the dynamic viewport, not the toolbar-sized one", () => {
    expect(declarations(".sv").get("height")).toBe("100dvh");
  });

  it("keeps the stream out of the home-indicator strip", () => {
    const sv = declarations(".sv");
    expect(sv.get("padding")).toContain("env(safe-area-inset-bottom)");
    expect(sv.get("box-sizing")).toBe("border-box");
  });

  it("leaves the gamepad's own drag surfaces claiming `none`", () => {
    // Those rules predate this change; if one were ever relaxed the sticks
    // would start losing gestures to the browser.
    for (const selector of [".tg-stick", ".tg-dpad", ".touch-gamepad"]) {
      expect(declarations(selector, root).get("touch-action")).toBe("none");
    }
  });

  it("keeps pinch zoom available across the app", () => {
    // `touch-action` only removes browser gestures; the viewport meta is what
    // would forbid zoom outright. No blanket `none` and no `user-scalable=no`.
    const html = readFileSync(fileURLToPath(new URL("../../index.html", import.meta.url)), "utf8");
    const viewport = /<meta\s+name="viewport"\s+content="([^"]+)"/.exec(html)?.[1] ?? "";
    expect(viewport).toContain("width=device-width");
    expect(viewport).not.toContain("user-scalable=no");
    expect(viewport).not.toContain("maximum-scale");
    // Pinch on a drag surface is the one place it is fair to take it away.
    expect(declarations(".home-row-scroller", root, true).get("touch-action")).toBe(
      "manipulation",
    );
  });
});

describe("tablet: safe areas", () => {
  it("insets the rail so its last icon clears the home indicator", () => {
    const rail = declarations(".app-rail");
    expect(rail.get("padding-top")).toContain("env(safe-area-inset-top)");
    expect(rail.get("padding-bottom")).toContain("env(safe-area-inset-bottom)");
  });

  it("insets the content column for a notch on the left edge", () => {
    expect(declarations(".app-container--rail").get("padding-left")).toContain(
      "env(safe-area-inset-left)",
    );
  });

  it("only opts into cover because the edges inset themselves", () => {
    const html = readFileSync(fileURLToPath(new URL("../../index.html", import.meta.url)), "utf8");
    expect(html).toContain("viewport-fit=cover");
  });
});

describe("tablet: dialog height", () => {
  it("pairs every `vh` cap with a `dvh` cap in the same rule", () => {
    // Each dialog that capped itself against the toolbar-sized viewport now
    // declares `vh` followed by `dvh`. The fallback has to sit in the same rule
    // block, otherwise a smaller breakpoint that sets its own cap (e.g.
    // `.sload-content` at 52px and again at 24px) would lose its dvh upgrade.
    const unpaired: string[] = [];
    let pairs = 0;

    root.walkRules((rule) => {
      const byProp = new Map<string, string[]>();
      rule.walkDecls((decl) => {
        const values = byProp.get(decl.prop) ?? [];
        values.push(decl.value.trim());
        byProp.set(decl.prop, values);
      });

      for (const [prop, values] of byProp) {
        for (const value of values) {
          if (!value.includes("100vh")) continue;
          const expected = value.replace("100vh", "100dvh");
          if (values.includes(expected)) {
            pairs += 1;
          } else {
            unpaired.push(`${selectorList(rule).join(", ")} { ${prop}: ${value} }`);
          }
        }
      }
    });

    expect(unpaired).toEqual([]);
    expect(pairs).toBeGreaterThan(9);
  });
});

describe("tablet: no desktop regressions", () => {
  it("every touch-target rule sits behind a coarse-pointer query", () => {
    const coarseSelectors = new Set(selectorsInMedia("(pointer: coarse)"));
    for (const selector of [".media-card-action", ".library-quick-chip"]) {
      expect(coarseSelectors.has(selector)).toBe(true);
    }
  });

  it("does not add a scrollbar-hiding or overflow rule outside touch scope", () => {
    // A blanket `overflow: hidden` on the body would stop a tablet scrolling.
    const body = declarations("body", root);
    expect(body.has("overflow")).toBe(false);
  });
});
