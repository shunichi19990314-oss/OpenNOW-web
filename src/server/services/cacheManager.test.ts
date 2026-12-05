import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, beforeEach, vi } from "vitest";

/**
 * The cache reader's expiry contract.
 *
 * `CacheManager` writes every entry with a 12-hour `expiresAt`, and the callers
 * that read it (`browseCatalog`, `fetchLibraryGames`, `fetchPublicGames`,
 * `fetchStorePanels`) never look at the metadata themselves — they treat a
 * non-null result as fresh. So the expiry check has to happen here. When it did
 * not, an expired entry was logged as "Cache hit (stale)" and returned anyway,
 * which meant a deploy could serve the same catalogue, library and public-games
 * payload until someone logged out (the only path that invalidates explicitly).
 */

async function freshCache(): Promise<{
  manager: { initialize(): Promise<void>; loadFromCache<T>(key: string): Promise<{ data: T } | null>; saveToCache<T>(key: string, data: T): Promise<void> };
  dir: string;
}> {
  // `cacheDir` is resolved once in the constructor from OPENNOW_DATA_DIR, so a
  // per-test data directory needs a fresh module instance.
  const dir = await mkdtemp(join(tmpdir(), "opennow-cache-"));
  process.env.OPENNOW_DATA_DIR = dir;
  // `cacheDir` is resolved in the constructor, so each test needs its own
  // module instance to get its own directory.
  vi.resetModules();
  const { cacheManager } = await import("./cacheManager");
  await cacheManager.initialize();
  return { manager: cacheManager, dir };
}

describe("cache expiry", () => {
  beforeEach(() => {
    delete process.env.OPENNOW_DATA_DIR;
  });

  it("returns a fresh entry", async () => {
    const { manager } = await freshCache();
    await manager.saveToCache("games:ja-v1:main:abc", ["fresh"]);
    expect(await manager.loadFromCache("games:ja-v1:main:abc")).toMatchObject({
      data: ["fresh"],
    });
  });

  it("treats an expired entry as a miss instead of serving it", async () => {
    const { writeFile } = await import("node:fs/promises");
    const { manager, dir } = await freshCache();
    const key = "games:ja-v1:library:v2:abc";
    // Same shape `saveToCache` writes, one hour past its expiry.
    const metadata = {
      timestamp: Date.now() - 13 * 60 * 60 * 1000,
      expiresAt: Date.now() - 60 * 60 * 1000,
    };
    await writeFile(
      join(dir, "gfn-cache", "games_ja-v1_library_v2_abc.json"),
      JSON.stringify({ data: ["stale"], metadata }),
    );

    expect(await manager.loadFromCache(key)).toBeNull();

    // And the unusable file is gone, so the directory does not fill up with
    // entries that can never be served again.
    const { existsSync } = await import("node:fs");
    expect(existsSync(join(dir, "gfn-cache", "games_ja-v1_library_v2_abc.json"))).toBe(false);
  });
});
