import { describe, expect, it } from "vitest";

import { canPersistFeatured, resolveFeaturedOwnership } from "./featuredOwnership";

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
});
