/**
 * Contract for the AI player, shared by the browser loop and the server proxy.
 *
 * Why a proxy at all: the API key belongs to the operator's Numes account and
 * is billed per token. It must never be shipped to the browser — otherwise any
 * visitor of the deployed app could read it from the bundle or the network tab
 * and spend the balance. The browser therefore asks this app's own server for a
 * decision, and the server is the only place that knows the key.
 */

/** Subset of the OpenAI chat-completions shape that the proxy relies on. */
export interface AiChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

/**
 * One captured frame of the stream.
 *
 * Kept as a JPEG data URL because that is what the provider accepts without
 * multipart plumbing, and because the whole payload must survive JSON. Sending
 * an image is roughly 200-1200 tokens depending on size, which is why the frame
 * is downscaled before it is attached.
 */
export interface AiPlayerFrame {
  /** `data:image/jpeg;base64,...` */
  dataUrl: string;
  /** Pixel size after downscaling, for the prompt and for logging. */
  width: number;
  height: number;
  /**
   * Tiny grayscale signature (client-only, stripped before sending) used to
   * skip re-sending a frame when the screen has not visibly changed.
   */
  signature?: number[];
}

/**
 * One frame of what the player can see and do.
 *
 * `frame` is optional: vision is what makes the AI stop repeating itself, but a
 * text-only provider still gets a usable (if blind) loop.
 */
export interface AiPlayerObservation {
  /** Game title, so the model knows what it is playing. */
  game: string;
  /** Elapsed seconds in this session. */
  elapsedSeconds: number;
  /** The model's own previous plan, echoed back for continuity. */
  plan?: string;
  /** Damage taken or other signals that the current plan is not working. */
  signals?: string[];
  /** Actions the caller allows the model to choose from. */
  availableActions: string[];
  /** Most recent capture of the stream, when vision is enabled. */
  frame?: AiPlayerFrame;
  /** The chat instruction from the visitor, when the AI is in chat mode. */
  instruction?: string;
  /** Recent conversation, oldest first (chat mode only). */
  conversation?: AiChatTurn[];
  /** What the loop did last round, so the model can avoid repeating it. */
  lastActions?: string[];
  /** Auto mode: how many consecutive rounds the same action was repeated. */
  repeatCount?: number;
}

export interface AiChatTurn {
  role: "user" | "assistant";
  text: string;
}

/** A single decoded action the browser will apply to the gamepad. */
export interface AiPlayerAction {
  /** Action name, one of `availableActions` (or a primitive button name). */
  action: string;
  /** How long to hold it, in milliseconds. */
  durationMs: number;
  /** Optional short reasoning, surfaced in the UI log. */
  note?: string;
}

export interface AiPlayerDecision {
  /** Short natural-language plan the model wants to follow next. */
  plan: string;
  actions: AiPlayerAction[];
  /** Reply addressed to the visitor (chat mode; a status line in auto mode). */
  reply?: string;
  /** Token usage reported by the provider, for the settings panel. */
  usage?: { inputTokens?: number; outputTokens?: number };
}

/**
 * What the proxy returns: the model's text, unparsed.
 *
 * Parsing stays in the browser because the action table lives there. Shipping
 * the raw text also keeps the trust boundary explicit — the server does not
 * vouch for the reply's shape.
 */
export interface AiPlayerDecideResponse {
  raw: string;
  usage?: { inputTokens?: number; outputTokens?: number };
  /**
   * Set when the screenshot was rejected upstream and the round was retried
   * as text-only.
   *
   * The request is still useful (the model can play from the observation), but
   * the visitor has to know the picture was dropped — otherwise a session that
   * silently stopped seeing the screen looks like the AI ignoring it.
   */
  droppedFrame?: boolean;
}

/**
 * Which upstream AI service answers a round.
 *
 * `numes` — the operator's Numes account (free models by default).
 * `openai` — OpenAI's API (GPT models), used when `OPENAI_API_KEY` is set.
 * `jarvisai` / `openminds` / `steyg` — GPT relays that only speak the
 *   Responses API (streaming), enabled by their `*_API_KEY` env vars.
 * `vsllm` — GPT relay over chat completions.
 * `gemini` — Google Gemini via its OpenAI-compatible chat endpoint.
 *
 * A provider is only offered when its key is set on the server; the transport
 * (chat completions vs Responses) is the server proxy's concern.
 */
export type AiPlayerProviderId =
  | "numes" | "openai" | "jarvisai" | "openminds" | "vsllm" | "steyg" | "gemini";

/** A selectable model, with the provider it belongs to. */
export interface AiPlayerModelOption {
  provider: AiPlayerProviderId;
  id: string;
  /** Whether the model accepts image input (a screenshot can be attached). */
  vision: boolean;
}

export interface AiPlayerProviderStatus {
  provider: AiPlayerProviderId;
  configured: boolean;
  model: string;
  vision: boolean;
}

export interface AiPlayerStatus {
  /** Server has a key configured (never reveals the key itself). */
  configured: boolean;
  /** Provider that answers when the request does not pick one. */
  provider: AiPlayerProviderId;
  /** Model id that will be used by default. */
  model: string;
  /** Base URL of the provider (no credentials). */
  baseUrl: string;
  /** Why the feature is unavailable, when `configured` is false. */
  reason?: "missing_key" | "disabled";
  /** Whether the configured model accepts image input. */
  vision: boolean;
  /** Providers whose server-side key is present, in preference order. */
  providers: AiPlayerProviderStatus[];
  /** Models the picker may offer right now (union over configured providers). */
  models: AiPlayerModelOption[];
}

/**
 * How the AI decides what to press.
 *
 * `auto`: observe → decide → press, on a timer.
 * `chat`: the visitor writes an instruction; the AI answers and acts on it.
 */
export type AiPlayerMode = "auto" | "chat";

/** Request body for `POST /api/ai/decide`. */
export interface AiPlayerDecideRequest {
  observation: AiPlayerObservation;
  /** Optional override picked in the UI; ignored when not in the allowlist. */
  model?: string;
  /** Optional provider override (`numes` / `openai`); must have a server key. */
  provider?: AiPlayerProviderId;
  /** Defaults to `auto` when omitted. */
  mode?: AiPlayerMode;
}

/** Request body for `POST /api/ai/chat`. */
export interface AiPlayerChatRequest {
  observation: AiPlayerObservation;
  /** The visitor's message. */
  message: string;
  /** Earlier turns, oldest first. */
  conversation?: AiChatTurn[];
  model?: string;
  provider?: AiPlayerProviderId;
  /** Whether to attach the captured frame (chat replies can be text-only). */
  includeFrame?: boolean;
}

/** Error codes the proxy returns so the UI can explain them. */
export type AiPlayerErrorCode =
  | "missing_key"
  | "disabled"
  | "rate_limited"
  | "upstream_error"
  /** Our own deadline expired before the provider answered. */
  | "upstream_timeout"
  | "invalid_response"
  | "budget_exceeded"
  | "frame_too_large";

export interface AiPlayerErrorBody {
  error: AiPlayerErrorCode;
  message: string;
  /** Seconds until the caller may retry (rate limiting). */
  retryAfterSeconds?: number;
  /**
   * How long the round actually waited, in milliseconds.
   *
   * A timeout message without a number is unfalsifiable: "took too long" cannot
   * be told apart from "we gave up after 3 s while the model needed 9 s".
   */
  waitedMs?: number;
  /** The model that was asked, so a slow model is identifiable in the log. */
  model?: string;
}

export const AI_PLAYER_DECIDE_PATH = "/api/ai/decide";
export const AI_PLAYER_CHAT_PATH = "/api/ai/chat";
export const AI_PLAYER_STATUS_PATH = "/api/ai/status";
export const AI_PLAYER_MODELS_PATH = "/api/ai/models";

/** Providers the AI player can talk to, in preference order. */
export const AI_PLAYER_PROVIDERS: readonly AiPlayerProviderId[] = [
  "numes", "openai", "jarvisai", "openminds", "vsllm", "steyg", "gemini",
];

export function isAiPlayerProviderId(value: unknown): value is AiPlayerProviderId {
  return typeof value === "string" && (AI_PLAYER_PROVIDERS as readonly string[]).includes(value);
}

/** Default model: one of the free, tool-capable models on Numes. */
export const AI_PLAYER_DEFAULT_MODEL = "z-ai/glm-5.3";

/** OpenAI (GPT) endpoints and models. */
export const AI_PLAYER_OPENAI_BASE_URL = "https://api.openai.com/v1";

/**
 * GPT models the picker offers, cheapest useful first.
 *
 * Every current OpenAI chat model accepts text *and* image input, so these are
 * all usable with 「画面画像を AI に送る」. The ids are the bare OpenAI names
 * (no `author/` prefix, unlike Numes), which is why model validation is
 * provider-specific.
 */
export const AI_PLAYER_OPENAI_SUGGESTED_MODELS = [
  "gpt-5.4-mini",
  "gpt-5.4",
  "gpt-6-luna",
  "gpt-6.2-sol",
] as const;

/** Model used for OpenAI when neither `AI_PLAYER_OPENAI_MODEL` nor `OPENAI_MODEL` is set. */
export const AI_PLAYER_OPENAI_DEFAULT_MODEL = "gpt-5.4-mini";

/** Relay / Gemini endpoints and models. Bare model ids (no `author/` prefix). */
export const AI_PLAYER_JARVISAI_BASE_URL = "https://jarvisai.to/v1";
export const AI_PLAYER_OPENMINDS_BASE_URL = "https://openminds.one/v1";
export const AI_PLAYER_VSLLM_BASE_URL = "https://vsllm.cc/v1";
export const AI_PLAYER_STEYG_BASE_URL = "https://steyg.one/v1";
export const AI_PLAYER_GEMINI_BASE_URL = "https://generativelanguage.googleapis.com/v1beta/openai";

/** GPT models the JarvisAI / OpenMinds relays expose. */
export const AI_PLAYER_RELAY_GPT_MODELS = ["gpt-6.1-sol", "gpt-6-astra", "gpt-6.3-astra"] as const;
export const AI_PLAYER_JARVISAI_DEFAULT_MODEL = "gpt-6.1-sol";
export const AI_PLAYER_OPENMINDS_DEFAULT_MODEL = "gpt-6.1-sol";
export const AI_PLAYER_VSLLM_DEFAULT_MODEL = "gpt-6.3-astra";
export const AI_PLAYER_STEYG_DEFAULT_MODEL = "gpt-6.3-astra";
export const AI_PLAYER_GEMINI_DEFAULT_MODEL = "gemini-2.5-flash-lite";
export const AI_PLAYER_GEMINI_SUGGESTED_MODELS = [
  "gemini-2.5-flash-lite",
  "gemini-2.5-flash",
  "gemini-2.5-pro",
] as const;

/**
 * Models the settings UI offers.
 *
 * All of them are free on Numes today (prompt and completion priced at 0), so
 * an operator who pastes a key can try the feature without adding credits.
 */
export const AI_PLAYER_SUGGESTED_MODELS = [
  // Fastest vision model on Numes by measured TTFT (453 ms, 2026-12-22).
  "google/gemini-2.5-flash-lite",
  "deepseek/deepseek-v4.1-flash:free",
  "z-ai/glm-5.3",
  "deepseek/deepseek-v4.1-flash",
  "moonshotai/kimi-k3.1-pro",
  // Image-capable choices, so "画面をAIに送る" can actually be used. Verified
  // against the catalogue's `input_modalities`; the first two are priced at 0.
  "qwen/qwen3.8-27b",
  "dealignai/glm-5.3-flash-uncensored-fp8",
  "uniboshi/kimi-k3-abliterated-v1",
] as const;

/** Picker suggestions per provider (the provider default is added by the server). */
export const AI_PLAYER_SUGGESTED_MODELS_BY_PROVIDER: Readonly<
  Record<AiPlayerProviderId, readonly string[]>
> = {
  numes: AI_PLAYER_SUGGESTED_MODELS,
  openai: AI_PLAYER_OPENAI_SUGGESTED_MODELS,
  jarvisai: AI_PLAYER_RELAY_GPT_MODELS,
  openminds: AI_PLAYER_RELAY_GPT_MODELS,
  vsllm: ["gpt-6.3-astra", "gpt-6.1-sol", "gpt-6-astra"],
  steyg: ["gpt-6.3-astra", "gpt-6.1-sol", "gpt-6-astra"],
  gemini: AI_PLAYER_GEMINI_SUGGESTED_MODELS,
};

/**
 * Models known to accept image input, so the UI can warn before spending.
 *
 * Verified against Numes' own catalogue (`input_modalities`), because sending
 * an image part to a text-only model is a hard `400 invalid_request` — every
 * round fails, nothing plays, and the visitor only sees an error. That is
 * exactly what happened while `z-ai/glm-5.3` was listed here: its catalogue
 * entry is `text` only, so the screenshot has to be dropped for it.
 */
export const AI_PLAYER_VISION_MODELS = [
  "google/gemini-2.5-flash-lite",
  "qwen/qwen3.8-27b",
  "dealignai/glm-5.3-flash-uncensored-fp8",
  "dealignai/deepseek-v4.1-flash-uncensored-fp8",
  "uniboshi/kimi-k3-abliterated-v1",
  // Every current OpenAI chat model reads images, so the GPT list joins here.
  ...AI_PLAYER_OPENAI_SUGGESTED_MODELS,
] as const;

/**
 * GPT model ids that accept images even when they are not in the list above
 * (an operator pinning a newer model via `AI_PLAYER_OPENAI_MODEL`).
 */
const OPENAI_VISION_MODEL_PATTERN = /^(?:gpt-(?:4o|4\.1|5|6)|o[1-9])(?:[.-]|$)/i;
/** Gemini chat models all accept image parts on the compatible endpoint. */
const GEMINI_VISION_MODEL_PATTERN = /^gemini-/i;

/**
 * Models whose measured latency makes them a poor fit for a per-round loop.
 *
 * These are thinking models: Numes' own 7-day statistics show
 * `moonshotai/kimi-k3.1-pro` at 8.4 s median / ~40 s p90 to first token. They
 * work — they are just slow enough that auto mode feels stuck, so the picker
 * says so instead of letting the visitor conclude the AI is broken.
 */
export const AI_PLAYER_SLOW_MODELS: Readonly<Record<string, string>> = {
  "moonshotai/kimi-k3.1-pro": "応答が遅いモデルです(実測: 最初の 1 文字まで約 8 秒、遅いときは 40 秒)。自動操作には不向きです。",
  "moonshotai/kimi-k3": "応答が遅いモデルです(思考モデルのため)。自動操作には不向きです。",
  "z-ai/glm-5.3": "応答が遅いモデルです(思考が常に有効)。自動操作には不向きです。",
};

/**
 * Model to switch to when the visitor turns screen-send on for a model that
 * cannot read images.
 *
 * Free on Numes today and image-capable, so the promise "the AI looks at the
 * screen" does not require the operator to add credits.
 */
export const AI_PLAYER_VISION_FALLBACK_MODEL = "qwen/qwen3.8-27b";

/** OpenAI model to fall back to when the visitor turns screen-send on. */
export const AI_PLAYER_OPENAI_VISION_FALLBACK_MODEL = AI_PLAYER_OPENAI_DEFAULT_MODEL;

/** Suggestion shown when the selected model cannot read images, per provider. */
export function visionFallbackModelFor(provider: AiPlayerProviderId): string {
  switch (provider) {
    case "openai": return AI_PLAYER_OPENAI_VISION_FALLBACK_MODEL;
    case "jarvisai": return AI_PLAYER_JARVISAI_DEFAULT_MODEL;
    case "openminds": return AI_PLAYER_OPENMINDS_DEFAULT_MODEL;
    case "vsllm": return AI_PLAYER_VSLLM_DEFAULT_MODEL;
    case "steyg": return AI_PLAYER_STEYG_DEFAULT_MODEL;
    case "gemini": return AI_PLAYER_GEMINI_DEFAULT_MODEL;
    default: return AI_PLAYER_VISION_FALLBACK_MODEL;
  }
}

/**
 * Whether `model` can accept image parts.
 *
 * Lives in the shared module so the panel and the proxy agree: a mismatch here
 * is what produced a hard `400` on every round. Model ids are disjoint across
 * providers (`author/model` on Numes, bare `gpt-…` on OpenAI), so the check
 * does not need the provider.
 */
export function modelSupportsVision(model: string): boolean {
  const candidate = model.trim();
  if ((AI_PLAYER_VISION_MODELS as readonly string[]).includes(candidate)) return true;
  return OPENAI_VISION_MODEL_PATTERN.test(candidate) || GEMINI_VISION_MODEL_PATTERN.test(candidate);
}

/** Clamp on how long a single injected press may be held. */
export const AI_PLAYER_MAX_ACTION_MS = 2_000;
export const AI_PLAYER_MIN_ACTION_MS = 30;

/** Frame capture bounds. Bigger images cost more tokens for no extra detail. */
export const AI_PLAYER_FRAME_MAX_WIDTH = 768;
export const AI_PLAYER_FRAME_MAX_HEIGHT = 432;
export const AI_PLAYER_FRAME_JPEG_QUALITY = 0.6;
/** Hard cap on the encoded data URL, enforced on both sides. */
export const AI_PLAYER_FRAME_MAX_BYTES = 1_500_000;

/**
 * Auto mode cadence, in milliseconds.
 *
 * Zero: the model's own latency already paces the loop, so a fixed extra
 * wait only adds dead time between rounds (Freefall-style: act as soon as
 * the decision lands). Failures still back off separately.
 */
export const AI_PLAYER_AUTO_INTERVAL_MS = 0;
/** A repeated identical action this many times forces a different choice. */
export const AI_PLAYER_REPEAT_LIMIT = 3;
