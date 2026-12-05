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

/**
 * Identity of the account a hero belongs to: the signed-in user plus the
 * provider endpoint their catalogue came from.
 *
 * The provider is part of the key because switching region/provider changes the
 * MARQUEE panel while the user id stays the same — leaving it out would let one
 * store's hero stay on screen after the other store was selected.
 *
 * Note this is the *provider* URL, not the effective (possibly region-overridden)
 * catalogue base URL: the hero route is always fetched from the provider, so a
 * key built from a region override would never match the identity on screen.
 */
export function featuredOwnerKeyFor(userId: string, streamingServiceUrl: string): string {
  return `${userId}\0${streamingServiceUrl}`;
}

/**
 * Whether a hero response that was requested for `requestedKey` may still be
 * painted, given the account the app is showing now.
 *
 * `currentKey` is deliberately the *current session*, not the owner of the
 * visible list: after a switch the hero is cleared, so there is nothing on
 * screen to compare against and the late response would otherwise be accepted.
 */
export function canPaintFeaturedResponse(
  requestedKey: string | null,
  currentKey: string | null,
): boolean {
  return requestedKey !== null && requestedKey === currentKey;
}
