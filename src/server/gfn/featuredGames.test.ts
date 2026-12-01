import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
  FEATURED_GAMES_CACHE_TTL_MS,
  isFeaturedCacheStale,
  isRememberedSnapshotUsable,
  REMEMBERED_GAMES_MAX_AGE_MS,
} from "./gamesCache";

const catalogSource = readFileSync(new URL("./catalogBrowse.ts", import.meta.url), "utf8");
const apiSource = readFileSync(new URL("../api.ts", import.meta.url), "utf8");

/**
 * The hero has its own, cheap request now.
 *
 * It used to be a slice of the `/api/catalog` response, which meant the banner
 * waited for the whole catalogue: paging (up to three pages of 100 apps), a
 * metadata enrichment query per 40 UUIDs, and the public-games merge. The grid
 * could already be on screen while the banner was still a skeleton — the
 * reported symptom.
 */
describe("featured games request", () => {
  it("is served by its own route, not a slice of the catalogue", () => {
    expect(apiSource).toContain('app.get("/api/catalog/featured"');
    const featuredRoute = apiSource.slice(apiSource.indexOf('app.get("/api/catalog/featured"'));
    const body = featuredRoute.slice(0, featuredRoute.indexOf('app.get("/api/catalog"'));
    expect(body).toContain("fetchFeaturedGames(");
    // The full catalogue path must not be anywhere near it.
    expect(body).not.toContain("browseCatalogUncached");
  });

  it("does not enrich or merge the full catalogue on the hero path", () => {
    const start = catalogSource.indexOf("export async function fetchFeaturedGamesUncached");
    expect(start).toBeGreaterThan(-1);
    const body = catalogSource.slice(start, catalogSource.indexOf("export async function fetchFeaturedGames(", start));
    // These are the expensive halves of the full catalogue.
    expect(body).not.toContain("enrichGamesWithMetadata");
    expect(body).not.toContain("fetchPublicGames");
    // One panel fetch, six titles.
    expect(body).toContain('["MARQUEE"]');
    expect(body).toContain(".slice(0, 6)");
  });

  it("serves a cached list rather than making the visitor wait", () => {
    const start = catalogSource.indexOf("export async function fetchFeaturedGamesResult(");
    const body = catalogSource.slice(start, start + 1400);
    // Cache read comes before the network path.
    expect(body.indexOf("loadAccountScopedFromCache")).toBeGreaterThan(-1);
    expect(body.indexOf("loadAccountScopedFromCache")).toBeLessThan(body.indexOf("fetchFeaturedGamesUncached"));
  });
});

describe("remembered first paint", () => {
  it("treats a missing or ancient timestamp as unusable", () => {
    const now = 1_000_000_000;
    expect(isRememberedSnapshotUsable(null, now)).toBe(false);
    expect(isRememberedSnapshotUsable(0, now)).toBe(false);
    expect(isRememberedSnapshotUsable(now - 60_000, now)).toBe(true);
    expect(isRememberedSnapshotUsable(now - REMEMBERED_GAMES_MAX_AGE_MS - 1, now)).toBe(false);
  });

  it("refreshes a featured list only after the short TTL", () => {
    const now = 1_000_000_000;
    expect(isFeaturedCacheStale(null, now)).toBe(true);
    expect(isFeaturedCacheStale(now - 1000, now)).toBe(false);
    expect(isFeaturedCacheStale(now - FEATURED_GAMES_CACHE_TTL_MS - 1, now)).toBe(true);
  });
});

describe("client wiring", () => {
  const clientApi = readFileSync(new URL("../../client/api.ts", import.meta.url), "utf8");
  const catalogHook = readFileSync(new URL("../../client/hooks/useCatalogData.ts", import.meta.url), "utf8");
  const snapshotLib = readFileSync(new URL("../../client/lib/catalogSnapshot.ts", import.meta.url), "utf8");

  it("reads the hero from its own route", () => {
    const line = clientApi.slice(clientApi.indexOf("fetchFeaturedGames:"));
    const body = line.slice(0, line.indexOf("\n"));
    expect(body).toContain("/api/catalog/featured");
    // The old implementation paged the whole catalogue for 20 titles.
    expect(body).not.toContain('"/api/catalog"');
  });

  it("remembers the hero so a return visit paints it from disk", () => {
    expect(snapshotLib).toContain("featuredGames?: GameInfo[]");
    expect(snapshotLib).toContain("Array.isArray(parsed.featuredGames)");
    // Written with the snapshot, restored on hydration.
    expect(catalogHook).toContain("featuredGames: latestFeaturedGamesRef.current");
    expect(catalogHook).toContain("applyFeaturedGames(rememberedFeatured)");
  });

  it("rewrites the snapshot once the hero arrives, without dropping a remembered one", () => {
    // The catalog/library handlers can finish before the hero request; they
    // would then persist an empty hero. And a failed refresh must not wipe a
    // remembered hero off the screen.
    expect(catalogHook).toContain("persistCatalogSnapshot(session, latestCatalogResult, latestLibraryGames, catalogQueryKey, proxyUrl)");
    const featuredRequest = catalogHook.slice(catalogHook.indexOf("window.openNow.fetchFeaturedGames"));
    const catchBlock = featuredRequest.slice(featuredRequest.indexOf(".catch("), featuredRequest.indexOf(".finally("));
    // Keeping the list is now conditional on ownership rather than
    // unconditional, so the catch may clear — but only through that decision.
    expect(catchBlock).toContain("resolveFeaturedOwnership");
    expect(catchBlock).not.toMatch(/applyFeaturedGames\(\[\]\);\s*\}\)\.finally/);
  });

  it("keeps one code path for writing the featured list", () => {
    // Every write goes through the helper, so the ref used for persistence
    // cannot drift from the state the page renders.
    expect(catalogHook.match(/setFeaturedGames\(/g) ?? []).toHaveLength(1);
    expect(catalogHook).toContain("const applyFeaturedGames = useCallback");
  });
});

describe("Codex review regressions", () => {
  it("refreshes the featured cache once it ages past the TTL", () => {
    // CacheManager keeps serving an entry after `expiresAt`; a plain read would
    // pin the first MARQUEE panel forever.
    const start = catalogSource.indexOf("export async function fetchFeaturedGamesResult");
    const body = catalogSource.slice(start, catalogSource.indexOf("export async function fetchFeaturedGames(", start));
    expect(body).toContain("isFeaturedCacheStale(cached.metadata?.timestamp ?? null)");
    // The stale check must gate the cache return, not follow it.
    expect(body.indexOf("isFeaturedCacheStale")).toBeLessThan(body.indexOf("return { games: cached.data }"));
  });

  it("refuses to let a browser cache an account-scoped hero", () => {
    // `private, max-age=60` is keyed by URL only, so switching accounts inside
    // the window showed account A's carousel to account B.
    const featuredRoute = apiSource.slice(apiSource.indexOf('app.get("/api/catalog/featured"'));
    const body = featuredRoute.slice(0, featuredRoute.indexOf('app.get("/api/catalog"'));
    expect(body).toContain('"Cache-Control", "no-store"');
    // Specifically: no time-based caching directive on this route.
    expect(body).not.toMatch(/setHeader\("Cache-Control",\s*"[^"]*max-age/);
  });
});

describe("featured refresh failures", () => {
  it("falls back to the cached list when the refresh throws", () => {
    // Expired beats nothing: an old banner is better than a hole at the top of
    // the page, and this used to throw away a perfectly usable list.
    const start = catalogSource.indexOf("export async function fetchFeaturedGamesResult");
    const body = catalogSource.slice(start, catalogSource.indexOf("export async function fetchFeaturedGames(", start));
    expect(body).toContain("catch (error)");
    expect(body).toContain("return { games: cached.data };");
    // The fallback must be gated on there being a cached list.
    expect(body).toMatch(/if \(cached\) \{[\s\S]{0,120}return \{ games: cached\.data \};/);
  });
});
