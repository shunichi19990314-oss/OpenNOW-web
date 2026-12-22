/**
 * Picker helpers for the AI player panel.
 *
 * Kept out of the component so the provider/model lists are unit-testable: an
 * OpenAI-only deployment must offer GPT models and nothing else, and a server
 * that predates the provider field must not leave the picker empty.
 */
import {
  AI_PLAYER_SUGGESTED_MODELS,
  modelSupportsVision,
  type AiPlayerModelOption,
  type AiPlayerProviderId,
  type AiPlayerStatus,
} from "../../shared/aiPlayer";

export interface AvailableProvider {
  provider: AiPlayerProviderId;
  model: string;
}

/**
 * Models the picker may offer.
 *
 * The server sends the list for exactly the providers whose key is present, so
 * an OpenAI-only deployment offers GPT and a Numes-only one does not offer GPT
 * at all. The hard-coded suggestions remain as a fallback for an older server
 * that returned no `models` field.
 */
export function modelOptionsFrom(status: AiPlayerStatus | null): AiPlayerModelOption[] {
  if (status?.models && status.models.length > 0) return status.models;
  if (!status) return [];
  return [status.model, ...AI_PLAYER_SUGGESTED_MODELS]
    .filter((id, index, list) => list.indexOf(id) === index)
    .map((id) => ({ provider: status.provider ?? "numes", id, vision: modelSupportsVision(id) }));
}

/** Providers that have a key, in the order the server reported them. */
export function providersOf(status: AiPlayerStatus | null): AvailableProvider[] {
  if (!status) return [];
  if (status.providers && status.providers.length > 0) {
    return status.providers
      .filter((entry) => entry.configured)
      .map((entry) => ({ provider: entry.provider, model: entry.model }));
  }
  return [{ provider: status.provider ?? "numes", model: status.model }];
}

/**
 * The model to select when the visitor switches provider.
 *
 * Carrying a Numes id over to OpenAI (or the other way round) is rejected by
 * the server, so the provider's own default is always preferred.
 */
export function modelForProvider(
  provider: AiPlayerProviderId,
  status: AiPlayerStatus | null,
  options: readonly AiPlayerModelOption[],
): string {
  const available = providersOf(status).find((entry) => entry.provider === provider);
  if (available?.model) return available.model;
  return options.find((option) => option.provider === provider)?.id ?? "";
}
