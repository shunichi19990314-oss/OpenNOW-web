import { afterEach, describe, expect, it, vi } from "vitest";

import { bridge } from "./api";
import {
  CATALOG_SNAPSHOT_KEY,
  loadCatalogSnapshot,
  saveCatalogSnapshot,
} from "./lib/catalogSnapshot";

function installFakeLocalStorage(): Map<string, string> {
  const store = new Map<string, string>();
  const fake = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, value);
    },
    removeItem: (key: string) => {
      store.delete(key);
    },
    clear: () => store.clear(),
    key: () => null,
    get length() {
      return store.size;
    },
  };
  Object.defineProperty(globalThis, "localStorage", {
    value: fake,
    configurable: true,
    writable: true,
  });
  return store;
}

afterEach(() => {
  delete (globalThis as { localStorage?: unknown }).localStorage;
  vi.restoreAllMocks();
});

describe("browser bridge: deleteCache", () => {
  it("removes the catalog snapshot that is actually written", async () => {
    // Regression: it used to remove `opennow.catalog.snapshot.v1`, a key no
    // code ever writes, while the real snapshot stayed on disk — and the
    // settings button still reported success.
    const store = installFakeLocalStorage();
    saveCatalogSnapshot({
      version: 1,
      userId: "user-1",
      streamingBaseUrl: "https://example.test",
      queryKey: "|",
      games: [{ id: "game-1" } as never],
      libraryGames: [],
      filterGroups: [],
      sortOptions: [],
      totalCount: 1,
      supportedCount: 1,
      savedAt: Date.now(),
    });
    expect(store.has(CATALOG_SNAPSHOT_KEY)).toBe(true);

    await bridge.deleteCache();

    expect(store.has(CATALOG_SNAPSHOT_KEY)).toBe(false);
    expect(loadCatalogSnapshot("user-1", "https://example.test", "|")).toBeNull();
  });

});
