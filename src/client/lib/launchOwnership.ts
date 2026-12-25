import type { GameInfo, GameVariant, StreamRegion, SubscriptionInfo } from "@shared/gfn";
import { isEpicStore, isGameInLibrary, isOwnedVariant } from "@shared/gfn";
import { gameIsFreeToPlay } from "./gameAccess";

export interface LaunchOwnershipError {
  title: string;
  description: string;
}

// Rendered in the launch error overlay, so the copy is Japanese. It lives here
// rather than in `t()` because the helper is sync and has no translator.
const EPIC_OWNERSHIP_ERROR: LaunchOwnershipError = {
  title: "Epic Games のライブラリが必要です",
  description:
    "この Epic Games 版は GeForce NOW のライブラリにありません。Epic に追加して GeForce NOW を同期するか、所有済みの別ストアを選んでください。",
};

export function isInstallToPlayGame(game: Pick<GameInfo, "playType">): boolean {
  return game.playType === "INSTALL_TO_PLAY";
}

function normalizeRegionName(value: string | undefined): string {
  return (value ?? "").trim().replace(/\s+/g, " ").toLowerCase();
}

export function resolveInstallToPlayStorageRegionUrl(
  game: Pick<GameInfo, "playType">,
  subscription: Pick<SubscriptionInfo, "storageAddon"> | null | undefined,
  regions: readonly StreamRegion[],
): string | null {
  if (!isInstallToPlayGame(game)) {
    return null;
  }

  const storageRegionName = normalizeRegionName(subscription?.storageAddon?.regionName);
  if (!storageRegionName) {
    return null;
  }

  return regions.find((region) => normalizeRegionName(region.name) === storageRegionName)?.url ?? null;
}

export function chooseAccountLinked(game: Pick<GameInfo, "playType" | "isInLibrary" | "variants">, selectedVariant?: GameVariant): boolean {
  if (isInstallToPlayGame(game)) {
    return false;
  }

  if (selectedVariant && isOwnedVariant(selectedVariant)) {
    return true;
  }

  if (game.isInLibrary === true) {
    return true;
  }

  return isGameInLibrary(game);
}

export function getEpicOwnershipLaunchError(selectedVariant?: GameVariant): LaunchOwnershipError | null {
  if (!selectedVariant) {
    return null;
  }

  if (!isEpicStore(selectedVariant.store)) {
    return null;
  }

  if (isOwnedVariant(selectedVariant)) {
    return null;
  }

  return EPIC_OWNERSHIP_ERROR;
}

export type EpicLaunchResolution =
  | { kind: "switch-variant"; variant: GameVariant }
  | { kind: "mark-owned"; variant: GameVariant }
  | { kind: "error"; error: LaunchOwnershipError };

/**
 * Decide what Play does when the selected variant is an Epic one the account
 * does not have in its GeForce NOW library.
 *
 * Epic linking is sign-in, not library sync, so a title the account plays
 * happily through another store (or a free-to-play title nobody has added
 * yet) shows up here as "not owned" even though it is launchable. Refusing
 * outright dead-ends those titles — 鳴潮 hit exactly this on 2026-12-25
 * while the official client launched it fine. So: prefer an owned variant
 * of the same game, add free-to-play titles to the library first, and only
 * refuse a paid Epic title the account genuinely does not own.
 */
export function resolveEpicLaunch(
  game: Pick<GameInfo, "playType" | "featureLabels" | "catalogSkuStrings" | "genres" | "variants">,
  selectedVariant?: GameVariant,
): EpicLaunchResolution | null {
  if (!selectedVariant || !isEpicStore(selectedVariant.store) || isOwnedVariant(selectedVariant)) {
    return null;
  }

  const ownedVariant = game.variants.find((variant) => variant.id !== selectedVariant.id && isOwnedVariant(variant));
  if (ownedVariant) {
    return { kind: "switch-variant", variant: ownedVariant };
  }

  if (gameIsFreeToPlay(game)) {
    return { kind: "mark-owned", variant: selectedVariant };
  }

  return { kind: "error", error: EPIC_OWNERSHIP_ERROR };
}
