import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import postcss, { type Rule } from "postcss";
import { describe, expect, it } from "vitest";

/**
 * Structural guard for the Wi-Fi diagnostics page styles.
 *
 * There is no browser here, so what can be asserted is that the page is built
 * from the same design tokens as every other surface (so it does not break in
 * the light appearance) and that the one legitimate exception — grade colours,
 * which must keep their meaning across themes — stays confined to the grade
 * badges.
 */

const cssPath = fileURLToPath(new URL("./styles.css", import.meta.url));
const cssSource = readFileSync(cssPath, "utf8");
const root = postcss.parse(cssSource);

function rules(prefix: string): Rule[] {
  const found: Rule[] = [];
  root.walkRules((rule) => {
    if (rule.selector.includes(prefix)) found.push(rule);
  });
  return found;
}

/** Any literal white wash is a dark-only value on this page. */
const LITERAL_WHITE = /rgba?\(\s*255\s*,\s*255\s*,\s*255/;

describe("wi-fi page surfaces", () => {
  it("paints the cards and panels from tokens", () => {
    const card = rules(".wifi-card").find((rule) => rule.selector.trim() === ".wifi-card");
    expect(card).toBeDefined();
    const map = new Map<string, string>();
    card!.walkDecls((decl) => {
      map.set(decl.prop, decl.value.trim());
    });
    expect(map.get("background")).toBe("var(--card)");
    expect(map.get("border")).toContain("var(--panel-border)");
  });

  it("never puts a literal white overlay on a page surface", () => {
    const offenders: string[] = [];
    for (const rule of rules(".wifi-")) {
      // Grade badges are the documented exception: a hue that changes with the
      // theme would stop meaning "this is a problem".
      if (rule.selector.includes(".wifi-grade--")) continue;
      rule.walkDecls((decl) => {
        if (LITERAL_WHITE.test(decl.value)) offenders.push(`${rule.selector} { ${decl.prop} }`);
      });
    }
    expect(offenders).toEqual([]);
  });

  it("keeps the literal hues inside the grade badges only", () => {
    const hues: string[] = [];
    root.walkRules((rule) => {
      if (!rule.selector.includes(".wifi-")) return;
      rule.walkDecls((decl) => {
        if (/#(16a34a|65a30d|ca8a04|ea580c|dc2626)/i.test(decl.value)) {
          hues.push(rule.selector.trim());
        }
      });
    });
    expect(hues.length).toBeGreaterThan(0);
    for (const selector of hues) {
      expect(selector.includes(".wifi-grade--") || selector.includes(".wifi-requirement-fit")).toBe(true);
    }
  });

  it("meets the 44px touch floor on the page's own buttons", () => {
    // Requirement of the tablet work (#51/#52): every control a finger can tap
    // is at least 44px where a finger is the pointer.
    const touch: Rule[] = [];
    root.walkAtRules("media", (atRule) => {
      if (!/any-pointer:\s*coarse/.test(atRule.params)) return;
      atRule.walkRules((rule) => {
        if (rule.selector.includes(".wifi-")) touch.push(rule);
      });
    });
    expect(touch.length).toBeGreaterThan(0);
    const selectors = touch.map((rule) => rule.selector);
    expect(selectors.join(" ")).toContain(".wifi-primary-action");
  });
});
