import { describe, expect, it } from "vitest";

import {
  canPaintFeaturedResponse,
  canPersistFeatured,
  featuredOwnerKeyFor,
  resolveFeaturedOwnership,
} from "./featuredOwnership";

/**
 * The hero may outlive a failed refresh, but never its account.
 *
 * Both branches here are regressions found in review: keeping the list
 * unconditionally leaked account A's carousel to account B, and clearing it
 * unconditionally threw away a perfectly good remembered hero on a transient
 * network error.
 */
describe("featured hero ownership", () => {
  const accountA = "user-a\0https://np-1.example";
  const accountB = "user-b\0https://np-1.example";

  it("keeps a list that belongs to the account being loaded", () => {
    expect(resolveFeaturedOwnership({ ownerKey: accountA, hasList: true }, accountA)).toBe("keep");
  });

  it("drops a list that belongs to another account", () => {
    // Switching A → B and failing must not leave A's titles on screen.
    expect(resolveFeaturedOwnership({ ownerKey: accountA, hasList: true }, accountB)).toBe("clear");
  });

  it("clears when there is nothing shown, regardless of the key", () => {
    expect(resolveFeaturedOwnership({ ownerKey: null, hasList: false }, accountA)).toBe("clear");
    expect(resolveFeaturedOwnership({ ownerKey: accountA, hasList: false }, accountA)).toBe("clear");
  });

  it("treats the same user on another provider as a different account", () => {
    const otherProvider = "user-a\0https://np-2.example";
    expect(resolveFeaturedOwnership({ ownerKey: accountA, hasList: true }, otherProvider)).toBe("clear");
  });

  it("only persists a hero that belongs to the session being saved", () => {
    expect(canPersistFeatured(accountA, accountA)).toBe(true);
    expect(canPersistFeatured(accountA, accountB)).toBe(false);
    expect(canPersistFeatured(null, accountB)).toBe(false);
  });

  it("rejects a hero response that an account switch made stale", () => {
    // The refresh path in `loadGames` used to be guarded only by the catalogue
    // load id, which an account switch does not bump: A's late response was
    // painted for B. Comparing the identity the request was made for against
    // the identity on screen now is what closes that.
    expect(canPaintFeaturedResponse(accountA, accountA)).toBe(true);
    expect(canPaintFeaturedResponse(accountA, accountB)).toBe(false);
    // Signed out while the request was in flight.
    expect(canPaintFeaturedResponse(accountA, null)).toBe(false);
    expect(canPaintFeaturedResponse(null, accountA)).toBe(false);
  });

  it("keys the hero on the provider endpoint, not the user alone", () => {
    expect(featuredOwnerKeyFor("user-a", "https://np-1.example")).toBe(accountA);
    expect(featuredOwnerKeyFor("user-a", "https://np-2.example")).not.toBe(accountA);
  });
});
