import { describe, expect, it } from "vitest";

import { HomePage } from "./HomePage";
import { renderToStaticMarkup } from "react-dom/server";

/**
 * The empty Home shelf used to be a dead end: 「ゲームが見つかりません」 and
 * nothing to do about it. After a cancelled launch (or when every locked title
 * is filtered out) it has to explain itself and offer the way out, otherwise
 * the report "home screen shows nothing" has no recovery path.
 */

const baseProps: Parameters<typeof HomePage>[0] = {
  games: [],
  searchQuery: "",
  onSearchChange: () => {},
  onPlayGame: () => {},
  favoriteGameIds: [],
  onToggleFavorite: () => {},
  isLoading: false,
  selectedGameId: "",
  onSelectGame: () => {},
  selectedVariantByGameId: {},
  onSelectGameVariant: () => {},
  filterGroups: [],
  selectedFilterIds: [],
  onToggleFilter: () => {},
  onClearFilters: () => {},
  sortOptions: [],
  selectedSortId: "relevance",
  onSortChange: () => {},
  totalCount: 0,
  supportedCount: 0,
};

describe("home empty state", () => {
  it("offers a retry when the catalogue request failed", () => {
    const markup = renderToStaticMarkup(
      <HomePage {...baseProps} loadFailed onRetryLoad={() => {}} />,
    );
    expect(markup).toContain("カタログを読み込めませんでした");
    expect(markup).toContain("再試行");
  });

  it("keeps the plain \"no games\" copy when nothing failed", () => {
    const markup = renderToStaticMarkup(<HomePage {...baseProps} />);
    expect(markup).toContain("ゲームが見つかりません");
    expect(markup).not.toContain("カタログを読み込めませんでした");
  });

  it("explains a shelf emptied by the \"hide unowned games\" setting", () => {
    const markup = renderToStaticMarkup(
      <HomePage {...baseProps} emptyBecauseLocked onOpenLockedGamesSetting={() => {}} />,
    );
    expect(markup).toContain("未所有のゲームを隠す");
    expect(markup).toContain("設定");
  });
});
