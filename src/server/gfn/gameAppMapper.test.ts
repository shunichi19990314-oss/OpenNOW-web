import { describe, expect, it } from "vitest";
import { appToGame, type AppData } from "./gameAppMapper";

describe("appToGame store labels", () => {
  it("labels a publisher-direct (appStore None) variant with the publisher", () => {
    const app: AppData = {
      id: "app-1",
      title: "鳴潮",
      publisherName: "KURO GAMES",
      variants: [
        { id: "kuro", appStore: "None" },
        { id: "epic", appStore: "EPIC_GAMES_STORE" },
      ],
    };
    const game = appToGame(app);
    expect(game.variants.map((variant) => variant.store)).toEqual(["KURO GAMES", "EPIC_GAMES_STORE"]);
    expect(game.availableStores).toEqual(["KURO GAMES", "EPIC_GAMES_STORE"]);
  });

  it("keeps a real store name untouched", () => {
    const app: AppData = {
      id: "app-2",
      title: "War Thunder",
      publisherName: "Gaijin",
      variants: [{ id: "steam", appStore: "STEAM" }],
    };
    expect(appToGame(app).variants[0].store).toBe("STEAM");
  });
});
