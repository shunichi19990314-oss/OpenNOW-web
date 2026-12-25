import type { GameInfo, GameVariant } from "@shared/gfn";
import { isOwnedVariant, normalizeGameStore } from "@shared/gfn";
import { getResolvedSelectedVariantId } from "./gameCardVariants";

export interface StoreOption {
  storeKey: string;
  store: string;
  variantId: string;
  isOwned: boolean;
  isActive: boolean;
}

function normalizeStoreOptionKey(store: string): string | null {
  const trimmed = store.trim();
  if (!trimmed) {
    return null;
  }

  const key = normalizeGameStore(trimmed);
  return key === "NONE" ? null : key;
}

/**
 * Publisher-direct variants arrive with `appStore: "None"` — 鳴潮's Kuro
 * Games launcher variant is one, next to its Epic variant. Dropping them
 * (the old behaviour) left exactly the games with a store choice showing
 * only one store, so the choice the official client offers was unreachable.
 * Label such a variant with the publisher, which is what the official
 * client calls it.
 */
function storeLabelForVariant(game: GameInfo, variant: GameVariant): string | null {
  if (normalizeStoreOptionKey(variant.store)) {
    return variant.store;
  }
  const publisher = (game.publisherName ?? game.developerName ?? "").trim();
  return publisher || null;
}

function getVariantForStore(variants: GameVariant[], activeVariantId?: string): GameVariant | undefined {
  const ownedVariant = variants.find((variant) => isOwnedVariant(variant));

  if (activeVariantId) {
    const activeVariant = variants.find((variant) => variant.id === activeVariantId);
    if (activeVariant && (isOwnedVariant(activeVariant) || !ownedVariant)) {
      return activeVariant;
    }
    return ownedVariant ?? activeVariant ?? variants[0];
  }

  return ownedVariant ?? variants[0];
}

export function getStoreOptions(game: GameInfo, selectedVariantId?: string): StoreOption[] {
  const resolvedSelectedVariantId = getResolvedSelectedVariantId(game, selectedVariantId);
  const variantsByStore = new Map<string, { label: string; variants: GameVariant[] }>();

  for (const variant of game.variants) {
    const storeLabel = storeLabelForVariant(game, variant);
    const storeKey = storeLabel ? normalizeStoreOptionKey(storeLabel) : null;
    if (!storeKey || !storeLabel) {
      continue;
    }

    const existing = variantsByStore.get(storeKey);
    if (existing) {
      existing.variants.push(variant);
    } else {
      variantsByStore.set(storeKey, { label: storeLabel, variants: [variant] });
    }
  }

  return [...variantsByStore.entries()].map(([storeKey, { label, variants }]) => {
    const activeVariantId = variants.find((variant) => variant.id === resolvedSelectedVariantId)?.id;
    const preferredVariant = getVariantForStore(variants, activeVariantId);

    return {
      storeKey,
      store: normalizeStoreOptionKey(preferredVariant?.store ?? "") ? (preferredVariant?.store ?? label) : label,
      variantId: preferredVariant?.id ?? variants[0]?.id ?? storeKey,
      isOwned: variants.some((variant) => isOwnedVariant(variant)),
      isActive: Boolean(activeVariantId),
    };
  });
}
