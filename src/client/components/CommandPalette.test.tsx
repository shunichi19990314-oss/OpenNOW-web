import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

import type { GameInfo } from "@shared/gfn";

import { CommandPalette } from "./CommandPalette";
import { HomePage } from "./HomePage";

/**
 * Render-level guards for the two new catalog surfaces.
 *
 * Neither component is reachable without a signed-in NVIDIA account, so a
 * static render is the only automated proof that their props, translation keys
 * and list shapes stay wired. Effects (focus, animation) do not run here.
 */

function game(id: string, title: string): GameInfo {
  return {
    id,
    title,
    selectedVariantIndex: 0,
    variants: [],
    imageUrl: `https://example.invalid/${id}.jpg`,
  };
}

const context = {
  games: [game("1", "Cyberpunk 2077"), game("2", "Portal 2")],
  playtime: {},
  favoriteIds: ["2"],
  canStream: true,
  isStreaming: true,
  pages: ["home", "library", "settings"] as const,
};

describe("CommandPalette", () => {
  it("renders nothing while closed", () => {
    const markup = renderToStaticMarkup(
      <CommandPalette open={false} onClose={() => {}} context={context} onRun={() => {}} />,
    );
    expect(markup).toBe("");
  });

  it("renders games, navigation and stream commands while open", () => {
    const markup = renderToStaticMarkup(
      <CommandPalette open onClose={() => {}} context={context} onRun={() => {}} />,
    );
    expect(markup).toContain("command-palette-panel");
    expect(markup).toContain("Cyberpunk 2077");
    expect(markup).toContain("Portal 2");
    expect(markup).toContain("command-palette-item");
    expect(markup).toContain("data-palette-active=\"true\"");
    // Favorited games are listed before the rest.
    expect(markup.indexOf("Portal 2")).toBeLessThan(markup.indexOf("Cyberpunk 2077"));
  });

  it("does not offer stream commands when nothing is streaming", () => {
    const idle = renderToStaticMarkup(
      <CommandPalette
        open
        onClose={() => {}}
        context={{ ...context, canStream: false, isStreaming: false }}
        onRun={() => {}}
      />,
    );
    expect(idle).not.toContain("stream:toggleStats");
    expect(idle).toContain("page:home");
  });
});

/**
 * The home hero used to appear only after its own featured request finished,
 * so the page first rendered without it and then pushed every row down. These
 * checks pin the reserved box and the property that matters: the rows below
 * start at the same place whether or not the hero data has arrived.
 */
describe("HomePage hero placeholder", () => {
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

  it("reserves the hero box while the featured request is pending", () => {
    const markup = renderHome({ isHeroPending: true });
    expect(markup).toContain("home-hero-skeleton");
    expect(markup).toContain('data-hero-placeholder="true"');
  });

  it("drops the placeholder once the hero data is settled", () => {
    expect(renderHome({ isHeroPending: false })).not.toContain("home-hero-skeleton");
  });

  it("does not keep the skeleton up just because the grid is empty", () => {
    // The condition used to include `games.length === 0`, so an empty grid held
    // a hero skeleton on screen with nothing behind it while a request that had
    // already failed or finished could never fill it.
    const markup = renderHome({ isHeroPending: false, games: [] });
    expect(markup).not.toContain("home-hero-skeleton");
  });

  it("still renders without the new prop (older callers)", () => {
    expect(renderHome({})).not.toContain("home-hero-skeleton");
  });
});
