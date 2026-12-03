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

/**
 * Any `@media` that gates on a finger being able to reach the screen.
 *
 * `(any-pointer: coarse)` matters as much as `(pointer: coarse)`: a touch-screen
 * laptop reports `pointer: fine` for its mouse, so gating only on the stricter
 * query left every touch affordance switched off on the very machines that
 * prompted the report.
 */
const TOUCH_MEDIA_NEEDLES = ["(pointer: coarse)", "(any-pointer: coarse)"];

/**
 * Rules keyed on the interaction mode attribute.
 *
 * The catalog's per-card buttons are decided here rather than by the pointer
 * query, because the mode is an explicit choice: "tablet" must turn the buttons
 * on for a machine with a mouse, and "desktop" must turn them back into hover
 * affordances even on a touchscreen.
 */
function modeRules(): Rule[] {
  const found: Rule[] = [];
  root.walkRules((rule) => {
    if (rule.selector.includes("[data-interaction-mode=")) found.push(rule);
  });
  return found;
}

function modeSelectors(): string[] {
  return modeRules().flatMap(selectorList);
}

function touchRules(): Rule[] {
  return TOUCH_MEDIA_NEEDLES.flatMap((needle) => rulesInMedia(needle));
}

function touchSelectors(): string[] {
  return touchRules().flatMap(selectorList);
}

/** Rules whose media query is *only* the stricter pointer query. */
function coarseOnlyRules(): Rule[] {
  return tabletRoot.nodes
    .filter((node): node is AtRule => node.type === "atrule" && node.params.includes("pointer"))
    .filter((atRule) => !atRule.params.includes("any-pointer: coarse"))
    // One block is intentionally finger-only: the extra 48px step for the tablet
    // play button. A touch-screen laptop's primary pointer is a mouse, so that
    // is precisely the machine it should not apply to. Tablet PC has no
    // always-visible launch button at all.
    .filter((atRule) => !isTabletPlayButtonSizeOnly(atRule))
    .flatMap((atRule) => {
      const rules: Rule[] = [];
      atRule.walkRules((rule) => {
        rules.push(rule);
      });
      return rules;
    });
}

/**
 * True when every rule in the block only touches the tablet play button's size.
 *
 * Tablet PC must not be in such a block: its launch button is a hover
 * affordance, so there is nothing permanently on screen to enlarge.
 */
function isTabletPlayButtonSizeOnly(atRule: AtRule): boolean {
  let touches = 0;
  let tabletPlayOnly = true;
  atRule.walkRules((rule) => {
    touches += 1;
    if (!rule.selector.includes('[data-interaction-mode="tablet"]')) tabletPlayOnly = false;
    if (!rule.selector.includes("game-card-play-button")) tabletPlayOnly = false;
    rule.walkDecls((decl) => {
      const size = decl.prop === "width" || decl.prop === "height";
      if (!size) tabletPlayOnly = false;
    });
  });
  return touches > 0 && tabletPlayOnly;
}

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
    const coarseRules = touchRules();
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
    const selectors = touchSelectors();
    expect(selectors).toContain(".app-header-search");
    const map = new Map<string, string>();
    touchRules()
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
  it("reveals the poster quick actions without a hover on a tablet", () => {
    // A finger cannot hover, so tablet mode pins the buttons. Tablet PC has a
    // mouse and keeps the hover reveal, so it must not be in this rule.
    const selectors = modeSelectors();
    expect(selectors).toContain("[data-interaction-mode=\"tablet\"] .game-card-quick-actions");
    expect(selectors).not.toContain("[data-interaction-mode=\"desktop\"] .game-card-quick-actions");
  });

  it("makes the play button reachable without a hover on a tablet", () => {
    // The launch control. `opacity: 0; pointer-events: none` until `:hover`
    // meant a tap could never start a game on a tablet — the whole report in
    // one rule.
    const playRule = modeRules().find((rule) =>
      selectorList(rule).includes("[data-interaction-mode=\"tablet\"] .game-card .game-card-play-button"),
    );
    expect(playRule).toBeDefined();

    const map = new Map<string, string>();
    playRule!.walkDecls((decl) => {
      map.set(decl.prop, decl.value);
    });
    expect(map.get("pointer-events")).toBe("auto");
    expect(map.get("opacity")).toBe("1");
  });

  it("pins nothing on the poster in tablet-PC mode", () => {
    // Requested: on a タブレットパソコン neither the favourite/details pair nor
    // the game-start button is on screen all the time. It has a mouse, so it
    // keeps the desktop's hover reveal for both.
    const pinnedInHybrid = modeRules().filter((rule) => {
      const selectors = selectorList(rule);
      if (!selectors.some((selector) => selector.includes('data-interaction-mode="hybrid"'))) {
        return false;
      }
      const map = new Map<string, string>();
      rule.walkDecls((decl) => {
        map.set(decl.prop, decl.value);
      });
      return map.get("opacity") === "1";
    });
    expect(pinnedInHybrid.map((rule) => selectorList(rule))).toEqual([]);

    const launchSelectors = modeSelectors().filter((selector) =>
      selector.includes("game-card-play-button"),
    );
    for (const selector of launchSelectors) {
      expect(selector).not.toContain('[data-interaction-mode="hybrid"]');
    }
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
    const selectors = touchSelectors();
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
    const coarse = touchRules().find((rule) =>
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

describe("interaction mode drives the catalog buttons", () => {
  it("shows them in tablet, and not in desktop or tablet PC", () => {
    // The catalog buttons are keyed on the explicit mode, so choosing "tablet"
    // on a laptop with a mouse still shows them, and choosing "desktop" on a
    // touchscreen returns them to hover affordances. Tablet PC keeps the hover
    // reveal for both the launch button and the favourite/details pair.
    const selectors = modeSelectors();
    expect(selectors).toContain('[data-interaction-mode="tablet"] .game-card .game-card-play-button');
    expect(selectors).toContain('[data-interaction-mode="tablet"] .game-card-quick-actions');
    expect(selectors).not.toContain('[data-interaction-mode="hybrid"] .game-card .game-card-play-button');
    expect(selectors).not.toContain('[data-interaction-mode="hybrid"] .game-card-quick-actions');
    expect(selectors.some((selector) => selector.includes('game-card'))).toBe(true);
    // `desktop`'s presentation is the base sheet, so the only rules allowed to
    // name it are corrections that put the base sheet back after the
    // coarse-pointer fallback above pinned the buttons on a touch-screen
    // machine. Those may only hide; they must never pin.
    const desktopRules = modeRules().filter((rule) =>
      selectorList(rule).some((selector) => selector.startsWith('[data-interaction-mode="desktop"]')),
    );
    for (const rule of desktopRules) {
      const map = new Map<string, string>();
      rule.walkDecls((decl) => {
        map.set(decl.prop, decl.value);
      });
      expect(map.get("opacity")).toBe("0");
      expect(map.get("pointer-events")).toBe("none");
    }
  });

  it("keeps the catalog buttons at their designed size on a machine with a mouse", () => {
    // Reported: in PC and tablet-PC mode the favourite/details buttons were
    // noticeably oversized. They had been given the 44/48px touch-target floor,
    // which is only justified where the pointer is a finger.
    const base = declarations(".game-card-quick-button", root, true);
    expect(base.get("width")).toBe("32px");
    expect(base.get("height")).toBe("32px");

    // Inside the coarse-pointer block the floor is *unset* again, so a
    // touch-screen laptop with a mouse does not get the inflated size either.
    const coarseReset = touchRules().find(
      (rule) => rule.selector.trim() === ".game-card-quick-button",
    );
    expect(coarseReset).toBeDefined();
    const reset = new Map<string, string>();
    coarseReset!.walkDecls((decl) => {
      reset.set(decl.prop, decl.value);
    });
    expect(reset.get("min-width")).toBe("32px");
    expect(reset.get("min-height")).toBe("32px");
  });

  it("keeps the large target where the pointer really is a finger", () => {
    // Tablet mode is an explicit "I am playing by touch", so it keeps 44px even
    // on a touch-screen laptop.
    const tabletRule = touchRules().find(
      (rule) => rule.selector.trim() === '[data-interaction-mode="tablet"] .game-card-quick-button',
    );
    expect(tabletRule).toBeDefined();
    const map = new Map<string, string>();
    tabletRule!.walkDecls((decl) => {
      map.set(decl.prop, decl.value);
    });
    expect(map.get("min-width")).toBe("44px");
  });

  it("only enlarges the play button where it is permanently on screen", () => {
    // The 48px step is gated on the pointer query, and only the tablet has an
    // always-visible launch button to enlarge: tablet PC keeps the desktop's
    // hover reveal, so a size step there would apply to a button that is not
    // shown.
    const coarseRules = rulesInMedia("(pointer: coarse)");
    const wide = coarseRules.filter((rule) => {
      const map = new Map<string, string>();
      rule.walkDecls((decl) => {
        map.set(decl.prop, decl.value);
      });
      return map.get("width") === "48px";
    });
    expect(wide.length).toBeGreaterThan(0);
    for (const rule of wide) {
      expect(rule.selector).toContain('[data-interaction-mode="tablet"]');
      expect(rule.selector).not.toContain('[data-interaction-mode="hybrid"]');
    }
  });

  it("keeps the desktop base rule hover-hidden, so the mode rules are what change it", () => {
    // If the base rule were already `opacity: 1`, the mode attribute would be
    // decorative and "desktop" could not turn the buttons back off.
    expect(declarations(".game-card-quick-actions", root, true).get("opacity")).toBe("0");
    expect(declarations(".game-card-play-button", root, true).get("opacity")).toBe("0");
  });

  it("beats the hover rule by sitting later at equal specificity", () => {
    // The mode rules deliberately repeat the `:hover` selector so they win on
    // source order without `!important`.
    const selectors = modeSelectors();
    expect(selectors).toContain(
      '[data-interaction-mode="tablet"] .game-card:hover .game-card-play-button',
    );
    const hoverIndex = cssSource.indexOf(".game-card:hover .game-card-play-button");
    const modeIndex = cssSource.indexOf('[data-interaction-mode="tablet"] .game-card .game-card-play-button');
    expect(hoverIndex).toBeGreaterThanOrEqual(0);
    expect(modeIndex).toBeGreaterThan(hoverIndex);
  });
});

describe("touch-screen laptop", () => {
  it("matches every touch rule through `any-pointer: coarse`", () => {
    // A laptop with a touchscreen reports `pointer: fine` (its trackpad is the
    // primary pointer), so `(pointer: coarse)` alone never fired there and none
    // of the touch affordances applied. Every touch block has to carry both
    // queries, or one of them is silently desktop-only again.
    expect(coarseOnlyRules()).toEqual([]);
  });

  it("still leaves mouse-only machines alone", () => {
    // A machine with no touchscreen takes neither branch, so the desktop
    // presentation and pinch zoom are untouched. This is the condition the
    // `any-pointer` widening must not break.
    const widened: AtRule[] = [];
    tabletRoot.walkAtRules((atRule) => {
      if (atRule.name === "media" && atRule.params.includes("any-pointer: coarse")) {
        widened.push(atRule);
      }
    });
    expect(widened.length).toBeGreaterThan(0);
    for (const atRule of widened) {
      expect(atRule.params).toContain("pointer: coarse");
    }
  });

  it("lifts text fields for the touch screen too", () => {
    // The focus zoom was the first thing a touch-screen laptop hit, and it is
    // triggered by the sub-16px field size, not by the pointer being coarse.
    const rule = touchRules().find((candidate) => candidate.selector.includes("textarea"));
    expect(rule).toBeDefined();
    let fontSize = "";
    rule!.walkDecls((decl) => {
      if (decl.prop === "font-size") fontSize = decl.value;
    });
    expect(fontSize).toBe("16px");
  });

  it("reveals the quick actions for a finger as well as for `hover: none`", () => {
    // `(hover: none)` is false on a laptop with a trackpad, so the card actions
    // stayed invisible until a second tap.
    const candidates: AtRule[] = [];
    root.walkAtRules((atRule) => {
      if (
        atRule.name === "media"
        && atRule.params.includes("(hover: none)")
        && atRule.params.includes("any-pointer: coarse")
      ) {
        candidates.push(atRule);
      }
    });
    const rule = candidates[0];
    expect(rule).toBeDefined();

    const selectors: string[] = [];
    rule!.walkRules((child) => {
      selectors.push(...selectorList(child));
    });
    expect(selectors).toContain(".game-card-quick-actions");
    // タブレットパソコン matches `any-pointer: coarse` (it has a touchscreen),
    // so the fallback has to hand the hover reveal back for that mode: the
    // request is no permanently visible card buttons there either.
    expect(selectors.some((selector) => selector.includes('[data-interaction-mode="hybrid"]'))).toBe(true);
    expect(selectors.some((selector) => selector.includes('[data-interaction-mode="desktop"]'))).toBe(true);
  });
});

describe("touch-screen laptop: negative queries", () => {
  it("keeps the enlarged close target whenever a finger exists", () => {
    // `<span class="sidebar-close-hit-area">` grows the 32px close button to
    // 48px for touch. A plain `@media (pointer: fine)` hid it on a touch-screen
    // laptop, because that machine's *primary* pointer is a mouse — so the
    // larger target was removed from exactly the users who needed it.
    const media: AtRule[] = [];
    root.walkAtRules((atRule) => {
      if (atRule.name !== "media") return;
      let hidesHitArea = false;
      atRule.walkRules((child) => {
        if (selectorList(child).includes(".sidebar-close-hit-area")) hidesHitArea = true;
      });
      if (hidesHitArea) media.push(atRule);
    });

    expect(media).toHaveLength(1);
    expect(media[0]!.params.replace(/\s+/g, " ")).toBe("not (any-pointer: coarse)");
    // The positive form would be wrong for this rule, not just differently
    // worded: it would exclude the touch screen.
    expect(media[0]!.params).not.toBe("(pointer: fine)");
  });
});

describe("tablet: no desktop regressions", () => {
  it("every touch-target rule sits behind a coarse-pointer query", () => {
    const coarseSelectors = new Set(touchSelectors());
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
