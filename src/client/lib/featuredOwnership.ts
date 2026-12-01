/**
 * Which account the hero on screen belongs to.
 *
 * The home page may keep a previous list when a refresh fails — a banner that is
 * an hour old beats a hole at the top of the page. The exception is a list that
 * belongs to a *different* account: after switching A → B, a failed request must
 * leave the hero empty rather than show B the titles A was shown, and the empty
 * list must not then be persisted into B's snapshot.
 *
 * Kept as a pure function because the surrounding hook cannot be exercised
 * without the whole auth lifecycle.
 */
export interface FeaturedOwnership {
  /** Identity of the account whose list is on screen, or null when empty. */
  ownerKey: string | null;
  /** True when a list is currently displayed. */
  hasList: boolean;
}

/**
 * What to do with the shown hero when a load for `incomingKey` starts or fails.
 *
 *  - `"keep"`   — the list on screen belongs to this account; leave it.
 *  - `"clear"`  — it belongs to another account, or there is nothing to keep.
 */
export function resolveFeaturedOwnership(
  shown: FeaturedOwnership,
  incomingKey: string,
): "keep" | "clear" {
  if (!shown.hasList) return "clear";
  return shown.ownerKey === incomingKey ? "keep" : "clear";
}

/**
 * Whether a list may be written into an account's snapshot.
 *
 * Guards the persistence step independently of the render path: the snapshot is
 * what the *next* visit trusts, so it must never describe another account.
 */
export function canPersistFeatured(ownerKey: string | null, sessionKey: string): boolean {
  return ownerKey !== null && ownerKey === sessionKey;
}
