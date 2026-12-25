import { describe, expect, it } from "vitest";
import type { GameInfo, GameVariant } from "@shared/gfn";
import { isOwnedVariant } from "@shared/gfn";
import { resolveEpicLaunch } from "./launchOwnership";

function variant(partial: Partial<GameVariant>): GameVariant {
  return { id: "1", store: "EPIC_GAMES_STORE", supportedControls: [], ...partial };
}

function game(partial: Partial<GameInfo>): Pick<GameInfo, "playType" | "featureLabels" | "catalogSkuStrings" | "genres" | "variants"> {
  return { variants: [], ...partial };
}

describe("isOwnedVariant", () => {
  it("honours the in-library flags, not only the status string", () => {
    expect(isOwnedVariant(variant({ inLibrary: true }))).toBe(true);
    expect(isOwnedVariant(variant({ librarySelected: true }))).toBe(true);
    expect(isOwnedVariant(variant({ libraryStatus: " manual " }))).toBe(true);
    expect(isOwnedVariant(variant({ libraryStatus: "NOT_IN_LIBRARY" }))).toBe(false);
    expect(isOwnedVariant(variant({}))).toBe(false);
  });
});

describe("resolveEpicLaunch", () => {
  it("does nothing for a non-Epic or already-owned variant", () => {
    const steam = variant({ id: "2", store: "STEAM" });
    expect(resolveEpicLaunch(game({ variants: [steam] }), steam)).toBeNull();
    const ownedEpic = variant({ libraryStatus: "PLATFORM_SYNC" });
    expect(resolveEpicLaunch(game({ variants: [ownedEpic] }), ownedEpic)).toBeNull();
    const flaggedEpic = variant({ inLibrary: true });
    expect(resolveEpicLaunch(game({ variants: [flaggedEpic] }), flaggedEpic)).toBeNull();
  });

  it("switches to an owned variant of the same game", () => {
    const epic = variant({ id: "10" });
    const steam = variant({ id: "11", store: "STEAM", libraryStatus: "MANUAL" });
    const result = resolveEpicLaunch(game({ variants: [epic, steam] }), epic);
    expect(result).toEqual({ kind: "switch-variant", variant: steam });
  });

  it("adds a free-to-play Epic title to the library instead of refusing it", () => {
    const epic = variant({ id: "20" });
    const result = resolveEpicLaunch(game({ playType: "FREE_TO_PLAY", variants: [epic] }), epic);
    expect(result).toEqual({ kind: "mark-owned", variant: epic });
  });

  it("still refuses a paid Epic title the account does not own", () => {
    const epic = variant({ id: "30" });
    const result = resolveEpicLaunch(game({ playType: "PURCHASE", variants: [epic] }), epic);
    expect(result?.kind).toBe("error");
  });
});
