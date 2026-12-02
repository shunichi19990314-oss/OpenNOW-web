import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { SETTINGS_SCOPE_LABEL_KEYS, SETTINGS_SCOPE_SEARCH_TERMS } from "./settingsTypes";

/**
 * Sections the browser build cannot serve are gone from the navigation, the
 * search scopes and the translations at the same time — a leftover scope would
 * point the search at a page that no longer renders.
 */
const navSource = readFileSync(
  fileURLToPath(new URL("./SettingsNav.tsx", import.meta.url)),
  "utf8",
);

const removed = ["stores", "updates", "thanks"];

describe("settings navigation", () => {
  it("no longer links the sections the web build cannot render", () => {
    for (const id of removed) {
      expect(navSource, id).not.toContain(`id: "${id}"`);
      expect(SETTINGS_SCOPE_SEARCH_TERMS, id).not.toHaveProperty(id);
      expect(SETTINGS_SCOPE_LABEL_KEYS, id).not.toHaveProperty(id);
    }
  });

  it("keeps the sections that do work", () => {
    for (const id of ["account", "subscription", "stream", "game", "interface", "ai", "about"]) {
      expect(navSource, id).toContain(`id: "${id}"`);
    }
  });
});
