import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

import type { GameInfo } from "@shared/gfn";

import { HomePage } from "./HomePage";

/**
 * Guards the removal of the "続きからプレイ" surface.
 *
 * It used to be three separate things on the home page: a rail of recent tiles
 * under the shelves, a leading "resume the game you played last" hero slide
 * with a プレイを再開 kicker and a 再開 action, and a compact resume card when the
 * hero had no data. It also remembered the server each game was last launched
 * on ("このサーバーで再開"). The request was to drop the whole feature, so the
 * home page must stay a plain catalog: no recency ordering, no resume wording,
 * no per-tile route line.
 *
 * These are static renders (no DOM here), which is enough: every surface was
 * plain markup driven by local playtime data, and that data is no longer a
 * home-page input at all.
 */

function game(id: string, title: string, extra: Partial<GameInfo> = {}): GameInfo {
  return {
    id,
    title,
    selectedVariantIndex: 0,
    variants: [{ id: `v-${id}`, store: "STEAM", supportedControls: [], libraryStatus: "OWNED" }],
    imageUrl: `https://example.invalid/${id}.jpg`,
    ...extra,
  };
}

function renderHome(props: Partial<Parameters<typeof HomePage>[0]> = {}): string {
  return renderToStaticMarkup(
    <HomePage
      games={[game("1", "Alpha")]}
      searchQuery=""
      onSearchChange={() => {}}
      onPlayGame={() => {}}
      favoriteGameIds={[]}
      onToggleFavorite={() => {}}
      isLoading={false}
      selectedGameId="1"
      onSelectGame={() => {}}
      selectedVariantByGameId={{}}
      onSelectGameVariant={() => {}}
      filterGroups={[]}
      selectedFilterIds={[]}
      onToggleFilter={() => {}}
      onClearFilters={() => {}}
      sortOptions={[]}
      selectedSortId="relevance"
      onSortChange={() => {}}
      totalCount={1}
      supportedCount={1}
      {...props}
    />,
  );
}

describe("home page has no resume surface", () => {
  const featured = [game("2", "Beta", { lastPlayed: "2026-02-01T00:00:00.000Z" })];

  it("does not render the continue-playing rail", () => {
    const markup = renderHome({ storeHeroGames: featured, games: featured });
    expect(markup).not.toContain("home-continue-row");
    expect(markup).not.toContain("home-continue-tile");
  });

  it("does not lead the hero with the last-played game", () => {
    // The hero must present the featured title, not a resume slide hijacking
    // slot 0 just because the browser remembers playing it.
    const markup = renderHome({
      games: [game("1", "Alpha", { lastPlayed: "2026-03-01T00:00:00.000Z" })],
      storeHeroGames: featured,
    });
    expect(markup).toContain("Beta");
    expect(markup).not.toContain("home-hero-kicker");
    expect(markup).not.toContain("プレイを再開");
    expect(markup).not.toContain("続きからプレイ");
  });

  it("does not render the compact resume card", () => {
    // It used to appear whenever a game had activity and there was no hero.
    const markup = renderHome({
      games: [game("1", "Alpha", { lastPlayed: "2026-03-01T00:00:00.000Z" })],
      storeHeroGames: [],
    });
    expect(markup).not.toContain("home-continue-card");
  });

  it("labels the hero's launch action as a plain play action", () => {
    // 再開 is gone with the resume wording; the button says プレイ.
    const markup = renderHome({ storeHeroGames: featured });
    expect(markup).toContain("home-hero-play");
    expect(markup).not.toContain(">再開<");
  });
});
