/**
 * Server-side proxy for the AI player.
 *
 * The browser never sees a provider key: it posts a compact observation here,
 * and this module turns it into a chat request against an OpenAI-compatible
 * endpoint (Numes or OpenAI) and returns the model's text for the client-side
 * parser to validate.
 *
 * Configuration is environment-only, matching how the rest of the operator
 * settings work (`SESSION_SECRET`, `OPENNOW_ACCESS_PASSWORD`, ...):
 *
 *   NUMES_API_KEY   sk-...                       (Numes; server-side only)
 *   NUMES_BASE_URL  https://api.numes.ai/api/v1  (optional override)
 *   AI_PLAYER_MODEL z-ai/glm-5.3                 (optional override)
 *
 *   OPENAI_API_KEY  sk-...                       (OpenAI / GPT; server-side only)
 *   OPENAI_BASE_URL https://api.openai.com/v1    (optional override)
 *   AI_PLAYER_OPENAI_MODEL gpt-5.4-mini          (optional override)
 *   AI_PLAYER_OPENAI_REASONING_EFFORT low        (optional: none/minimal/low/medium/high/xhigh)
 *
 *   JARVISAI_API_KEY / OPENMINDS_API_KEY / STEYG_API_KEY
 *                                                (GPT relays, Responses API + streaming)
 *   VSLLM_API_KEY                                (GPT relay, chat completions)
 *   GEMINI_API_KEY                               (Gemini, OpenAI-compatible chat)
 *   Each also takes AI_PLAYER_<PROVIDER>_MODEL and <PROVIDER>_BASE_URL overrides.
 *
 *   AI_PLAYER_DAILY_REQUESTS  0                  (per-user/day cap, 0 = off)
 *   AI_PLAYER_TIMEOUT_MS      60000              (per-request deadline)
 *
 * Any one key is enough to enable the feature; with several set, Numes stays
 * the default provider and the panel lets the visitor switch.
 */
import {
  AI_PLAYER_CHAT_SYSTEM_PROMPT,
  AI_PLAYER_SYSTEM_PROMPT,
  buildObservationText,
  buildUserContent,
  type AiMessageContent,
} from "@shared/aiPlayerPrompt";
import {
  AI_PLAYER_DEFAULT_MODEL,
  AI_PLAYER_FRAME_MAX_BYTES,
  AI_PLAYER_OPENAI_BASE_URL,
  AI_PLAYER_OPENAI_DEFAULT_MODEL,
  AI_PLAYER_GEMINI_BASE_URL,
  AI_PLAYER_GEMINI_DEFAULT_MODEL,
  AI_PLAYER_JARVISAI_BASE_URL,
  AI_PLAYER_JARVISAI_DEFAULT_MODEL,
  AI_PLAYER_OPENMINDS_BASE_URL,
  AI_PLAYER_OPENMINDS_DEFAULT_MODEL,
  AI_PLAYER_PROVIDERS,
  AI_PLAYER_STEYG_BASE_URL,
  AI_PLAYER_STEYG_DEFAULT_MODEL,
  AI_PLAYER_SUGGESTED_MODELS_BY_PROVIDER,
  AI_PLAYER_VSLLM_BASE_URL,
  AI_PLAYER_VSLLM_DEFAULT_MODEL,
  isAiPlayerProviderId,
  modelSupportsVision,
  type AiChatMessage,
  type AiPlayerChatRequest,
  type AiPlayerDecideRequest,
  type AiPlayerDecideResponse,
  type AiPlayerErrorBody,
  type AiPlayerErrorCode,
  type AiPlayerFrame,
  type AiPlayerMode,
  type AiPlayerModelOption,
  type AiPlayerObservation,
  type AiPlayerProviderId,
  type AiPlayerProviderStatus,
  type AiPlayerStatus,
} from "@shared/aiPlayer";

export { modelSupportsVision };

const DEFAULT_NUMES_BASE_URL = "https://api.numes.ai/api/v1";
/**
 * Deadline for one provider round-trip.
 *
 * Thinking models are slow and the free endpoints are slower still: Numes'
 * published 7-day medians are 8.4 s to first token for `moonshotai/kimi-k3.1-pro`
 * and a p90 of ~40 s, so a 20 s cap aborted perfectly healthy requests and the
 * panel showed nothing but "時間切れ" forever. 60 s sits above the p90 of every
 * model offered in the picker while still bounding a hung connection.
 */
const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;
const MIN_REQUEST_TIMEOUT_MS = 5_000;
const MAX_REQUEST_TIMEOUT_MS = 180_000;

export function resolveRequestTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number.parseInt(readEnvFrom(env, "AI_PLAYER_TIMEOUT_MS"), 10);
  if (!Number.isFinite(raw)) return DEFAULT_REQUEST_TIMEOUT_MS;
  return Math.min(MAX_REQUEST_TIMEOUT_MS, Math.max(MIN_REQUEST_TIMEOUT_MS, raw));
}
const MAX_OBSERVATION_FIELD = 2_000;
const MAX_ACTIONS_OFFERED = 40;
/** A data URL is base64, so the string is ~4/3 the image size. */
const MAX_FRAME_DATA_URL_LENGTH = Math.ceil(AI_PLAYER_FRAME_MAX_BYTES / 3) * 4;

/**
 * Model ids an operator may pin without exposing the key.
 *
 * The allowlist is not about cost — free models cost nothing — but about
 * blast radius: the model id is a user-supplied string in the request body, and
 * an unrestricted value would let any visitor route traffic (and the operator's
 * key) to arbitrary third-party hosts if the provider ever honours
 * `provider/base_url` routing.
 *
 * Numes ids are `author/model`; OpenAI (GPT) ids are bare (`gpt-5.4-mini`), and
 * a slash must not be accepted there.
 */
const NUMES_MODEL_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}\/[a-z0-9][a-z0-9._-]{0,63}$/i;
const OPENAI_MODEL_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/i;

/** Kept under its old name for the internals export used in tests. */
const ALLOWED_MODEL_PATTERN = NUMES_MODEL_PATTERN;

/**
 * Reasoning effort values OpenAI accepts for its thinking models.
 *
 * `low` is the default we send: the AI player wants a tiny JSON decision per
 * round, so reasoning effort above low mostly adds latency to a per-round loop.
 * `none`/`minimal` are only available on some models, which is why they are
 * opt-in through the environment variable instead of the default.
 */
const REASONING_EFFORT_VALUES = ["none", "minimal", "low", "medium", "high", "xhigh"] as const;
type ReasoningEffort = typeof REASONING_EFFORT_VALUES[number];

export interface AiPlayerProviderConfig {
  id: AiPlayerProviderId;
  apiKey: string;
  baseUrl: string;
  model: string;
  /** OpenAI only: value of `reasoning_effort` to send for thinking models. */
  reasoningEffort?: ReasoningEffort;
  /**
   * Wire protocol. JarvisAI / OpenMinds / STEYG only accept the Responses
   * API with streaming; everything else speaks chat completions.
   */
  transport?: "chat" | "responses";
}

export interface AiPlayerConfig {
  /** Every known provider, in preference order (a missing key means unusable). */
  providers: AiPlayerProviderConfig[];
  dailyRequestCap: number;
}

function normalizeBaseUrl(raw: string, fallback: string): string {
  // Strip a trailing slash: "https://x/api/v1/" + "/chat/completions" would
  // otherwise produce a double slash that some gateways 404.
  return (raw || fallback).replace(/\/+$/, "");
}

function readReasoningEffort(env: NodeJS.ProcessEnv): ReasoningEffort | undefined {
  const raw = readEnvFrom(env, "AI_PLAYER_OPENAI_REASONING_EFFORT").toLowerCase();
  return (REASONING_EFFORT_VALUES as readonly string[]).includes(raw) ? raw as ReasoningEffort : undefined;
}

/**
 * Reads configuration from the environment.
 *
 * Called per request rather than cached at import time so a deploy-time env
 * change does not require a code change, and so tests can inject a value.
 */
const PROVIDER_ENV: ReadonlyArray<{
  id: AiPlayerProviderId;
  keyEnv: string;
  baseEnv: string;
  defaultBaseUrl: string;
  modelEnv: string;
  defaultModel: string;
  transport: "chat" | "responses";
}> = [
  { id: "numes", keyEnv: "NUMES_API_KEY", baseEnv: "NUMES_BASE_URL", defaultBaseUrl: DEFAULT_NUMES_BASE_URL, modelEnv: "AI_PLAYER_MODEL", defaultModel: AI_PLAYER_DEFAULT_MODEL, transport: "chat" },
  { id: "openai", keyEnv: "OPENAI_API_KEY", baseEnv: "OPENAI_BASE_URL", defaultBaseUrl: AI_PLAYER_OPENAI_BASE_URL, modelEnv: "AI_PLAYER_OPENAI_MODEL", defaultModel: AI_PLAYER_OPENAI_DEFAULT_MODEL, transport: "chat" },
  { id: "jarvisai", keyEnv: "JARVISAI_API_KEY", baseEnv: "JARVISAI_BASE_URL", defaultBaseUrl: AI_PLAYER_JARVISAI_BASE_URL, modelEnv: "AI_PLAYER_JARVISAI_MODEL", defaultModel: AI_PLAYER_JARVISAI_DEFAULT_MODEL, transport: "responses" },
  { id: "openminds", keyEnv: "OPENMINDS_API_KEY", baseEnv: "OPENMINDS_BASE_URL", defaultBaseUrl: AI_PLAYER_OPENMINDS_BASE_URL, modelEnv: "AI_PLAYER_OPENMINDS_MODEL", defaultModel: AI_PLAYER_OPENMINDS_DEFAULT_MODEL, transport: "responses" },
  { id: "vsllm", keyEnv: "VSLLM_API_KEY", baseEnv: "VSLLM_BASE_URL", defaultBaseUrl: AI_PLAYER_VSLLM_BASE_URL, modelEnv: "AI_PLAYER_VSLLM_MODEL", defaultModel: AI_PLAYER_VSLLM_DEFAULT_MODEL, transport: "chat" },
  { id: "steyg", keyEnv: "STEYG_API_KEY", baseEnv: "STEYG_BASE_URL", defaultBaseUrl: AI_PLAYER_STEYG_BASE_URL, modelEnv: "AI_PLAYER_STEYG_MODEL", defaultModel: AI_PLAYER_STEYG_DEFAULT_MODEL, transport: "responses" },
  { id: "gemini", keyEnv: "GEMINI_API_KEY", baseEnv: "GEMINI_BASE_URL", defaultBaseUrl: AI_PLAYER_GEMINI_BASE_URL, modelEnv: "AI_PLAYER_GEMINI_MODEL", defaultModel: AI_PLAYER_GEMINI_DEFAULT_MODEL, transport: "chat" },
];

export function resolveAiPlayerConfig(env: NodeJS.ProcessEnv = process.env): AiPlayerConfig {
  const cap = Number.parseInt(readEnvFrom(env, "AI_PLAYER_DAILY_REQUESTS"), 10);
  return {
    providers: PROVIDER_ENV.map((spec) => ({
      id: spec.id,
      apiKey: readEnvFrom(env, spec.keyEnv),
      baseUrl: normalizeBaseUrl(readEnvFrom(env, spec.baseEnv), spec.defaultBaseUrl),
      model: readEnvFrom(env, spec.modelEnv) || spec.defaultModel,
      transport: spec.transport,
      ...(spec.id === "openai" ? { reasoningEffort: readReasoningEffort(env) } : {}),
    })),
    dailyRequestCap: Number.isFinite(cap) && cap > 0 ? cap : 0,
  };
}

function readEnvFrom(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  return typeof value === "string" ? value.trim() : "";
}

/** The key each provider reads from the environment, for error messages. */
function apiKeyEnvName(provider: AiPlayerProviderId): string {
  return PROVIDER_ENV.find((spec) => spec.id === provider)?.keyEnv ?? "NUMES_API_KEY";
}

const PROVIDER_LABELS: Readonly<Record<AiPlayerProviderId, string>> = {
  numes: "Numes",
  openai: "OpenAI / GPT",
  jarvisai: "JarvisAI",
  openminds: "OpenMinds",
  vsllm: "vsllm",
  steyg: "STEYG",
  gemini: "Gemini",
};

function findProvider(config: AiPlayerConfig, id: AiPlayerProviderId): AiPlayerProviderConfig | undefined {
  return config.providers.find((provider) => provider.id === id);
}

/** Providers that have a usable key, in preference order. */
function configuredProviders(config: AiPlayerConfig): AiPlayerProviderConfig[] {
  const order = AI_PLAYER_PROVIDERS;
  return config.providers
    .filter((provider) => provider.apiKey.length > 0)
    .slice()
    .sort((left, right) => order.indexOf(left.id) - order.indexOf(right.id));
}

function defaultProvider(config: AiPlayerConfig): AiPlayerProviderConfig | undefined {
  return configuredProviders(config)[0];
}

/** Models the picker may offer for `provider`: its default plus the suggestions. */
function suggestedModelsFor(provider: AiPlayerProviderConfig): string[] {
  const suggested = AI_PLAYER_SUGGESTED_MODELS_BY_PROVIDER[provider.id];
  return Array.from(new Set([provider.model, ...suggested]));
}

/**
 * Status shown in the settings panel. Never includes a key.
 *
 * Lists every provider and the models the picker can offer, so the browser can
 * switch between Numes and OpenAI without hard-coding either list.
 */
export function describeAiPlayerStatus(config: AiPlayerConfig = resolveAiPlayerConfig()): AiPlayerStatus {
  const configured = configuredProviders(config);
  const active = configured[0];
  const providers: AiPlayerProviderStatus[] = AI_PLAYER_PROVIDERS.map((id) => {
    const provider = findProvider(config, id);
    const hasKey = Boolean(provider && provider.apiKey.length > 0);
    const model = provider?.model ?? "";
    return {
      provider: id,
      configured: hasKey,
      model,
      vision: hasKey ? modelSupportsVision(model) : false,
    };
  });
  const models: AiPlayerModelOption[] = configured.flatMap((provider) =>
    suggestedModelsFor(provider).map((id) => ({
      provider: provider.id,
      id,
      vision: modelSupportsVision(id),
    })),
  );
  return {
    configured: configured.length > 0,
    provider: active?.id ?? AI_PLAYER_PROVIDERS[0],
    model: active?.model ?? findProvider(config, AI_PLAYER_PROVIDERS[0])?.model ?? AI_PLAYER_DEFAULT_MODEL,
    baseUrl: active?.baseUrl ?? findProvider(config, AI_PLAYER_PROVIDERS[0])?.baseUrl ?? DEFAULT_NUMES_BASE_URL,
    reason: configured.length > 0 ? undefined : "missing_key",
    vision: active ? modelSupportsVision(active.model) : false,
    providers,
    models,
  };
}

export class AiPlayerError extends Error {
  public readonly code: AiPlayerErrorCode;
  public readonly statusCode: number;
  public readonly retryAfterSeconds?: number;
  public readonly waitedMs?: number;
  public readonly model?: string;

  constructor(
    code: AiPlayerErrorCode,
    message: string,
    statusCode: number,
    retryAfterSeconds?: number,
    extra: { waitedMs?: number; model?: string } = {},
  ) {
    super(message);
    this.name = "AiPlayerError";
    this.code = code;
    this.statusCode = statusCode;
    this.retryAfterSeconds = retryAfterSeconds;
    this.waitedMs = extra.waitedMs;
    this.model = extra.model;
  }

  toBody(): AiPlayerErrorBody {
    return {
      error: this.code,
      message: this.message,
      ...(this.retryAfterSeconds !== undefined ? { retryAfterSeconds: this.retryAfterSeconds } : {}),
      ...(this.waitedMs !== undefined ? { waitedMs: this.waitedMs } : {}),
      ...(this.model ? { model: this.model } : {}),
    };
  }
}

function sanitizeField(value: unknown, maxLength = MAX_OBSERVATION_FIELD): string {
  if (typeof value !== "string") return "";
  // Control characters would break the prompt structure and waste tokens.
  return value.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, maxLength).trim();
}

/**
 * Validates the observation before it reaches the provider.
 *
 * Every field is bounded: the request body is attacker-controlled, and an
 * unbounded `signals` array or a 10 MB `plan` would be billed to the operator.
 */
export function sanitizeObservation(raw: unknown): AiPlayerObservation {
  if (!raw || typeof raw !== "object") {
    throw new AiPlayerError("invalid_response", "観測データの形式が不正です。", 400);
  }
  const record = raw as Record<string, unknown>;
  const availableActions = Array.isArray(record.availableActions)
    ? record.availableActions
      .map((value) => sanitizeField(value, 32).toLowerCase())
      .filter((value) => value.length > 0)
      .slice(0, MAX_ACTIONS_OFFERED)
    : [];
  const elapsed = Number(record.elapsedSeconds);
  const signals = Array.isArray(record.signals)
    ? record.signals.map((value) => sanitizeField(value, 120)).filter(Boolean).slice(0, 6)
    : undefined;
  const conversation = Array.isArray(record.conversation)
    ? record.conversation
      .slice(-10)
      .map((turn) => {
        if (!turn || typeof turn !== "object") return null;
        const entry = turn as Record<string, unknown>;
        const role = entry.role === "assistant" ? "assistant" as const : "user" as const;
        const text = sanitizeField(entry.text, 600);
        return text ? { role, text } : null;
      })
      .filter((turn): turn is { role: "user" | "assistant"; text: string } => turn !== null)
    : undefined;

  return {
    game: sanitizeField(record.game, 120) || "unknown game",
    elapsedSeconds: Number.isFinite(elapsed) ? Math.max(0, Math.min(86_400, Math.round(elapsed))) : 0,
    plan: sanitizeField(record.plan, 400) || undefined,
    signals,
    availableActions,
    frame: sanitizeFrame(record.frame),
    instruction: sanitizeField(record.instruction, 600) || undefined,
    conversation,
    lastActions: Array.isArray(record.lastActions)
      ? record.lastActions.map((value) => sanitizeField(value, 32).toLowerCase()).filter(Boolean).slice(0, 8)
      : undefined,
    repeatCount: Number.isFinite(Number(record.repeatCount))
      ? Math.max(0, Math.min(100, Math.round(Number(record.repeatCount))))
      : undefined,
  };
}

/**
 * Validates a captured frame.
 *
 * Only a JPEG data URL is accepted: the value is forwarded verbatim to the
 * provider inside a JSON body, so an arbitrary URL (or an SVG data URL, which
 * can carry script) must not pass. Oversized payloads are refused rather than
 * silently truncated — a half image would be billed and be useless.
 */
export function sanitizeFrame(raw: unknown): AiPlayerFrame | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const record = raw as Record<string, unknown>;
  const dataUrl = typeof record.dataUrl === "string" ? record.dataUrl : "";
  if (!dataUrl.startsWith("data:image/jpeg;base64,")) return undefined;
  if (dataUrl.length > MAX_FRAME_DATA_URL_LENGTH) {
    throw new AiPlayerError("frame_too_large", "取得した画面が大きすぎるため送信できません。", 413);
  }
  const width = Number(record.width);
  const height = Number(record.height);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return undefined;
  }
  return { dataUrl, width: Math.round(width), height: Math.round(height) };
}

/**
 * Picks the provider for a request.
 *
 * A provider the browser asked for must have a server key; anything unknown
 * falls back to the default (Numes if present, otherwise OpenAI). The provider
 * is never inferred from the model id: a made-up name must not be able to pick
 * a host.
 */
export function resolveRequestProvider(requested: unknown, config: AiPlayerConfig): AiPlayerProviderConfig {
  if (isAiPlayerProviderId(requested)) {
    const provider = findProvider(config, requested);
    if (provider && provider.apiKey.length > 0) return provider;
    throw new AiPlayerError(
      "missing_key",
      `AI プレイヤー(${PROVIDER_LABELS[requested]})が未設定です。`
        + `サーバーに ${apiKeyEnvName(requested)} を設定してください。`,
      503,
    );
  }
  if (requested !== undefined && requested !== null && requested !== "") {
    throw new AiPlayerError("invalid_response", "プロバイダの指定が不正です。", 400);
  }
  const fallback = defaultProvider(config);
  if (!fallback) {
    throw new AiPlayerError(
      "missing_key",
      "AI プレイヤーが未設定です。サーバーに NUMES_API_KEY / OPENAI_API_KEY / JARVISAI_API_KEY / OPENMINDS_API_KEY / VSLLM_API_KEY / STEYG_API_KEY / GEMINI_API_KEY のいずれかを設定してください。",
      503,
    );
  }
  return fallback;
}

/**
 * Picks the model for a request, refusing anything outside the allowlist.
 *
 * The shape depends on the provider: Numes ids are `author/model`, OpenAI ids
 * are bare (`gpt-5.4-mini`) and a slash is rejected there.
 */
export function resolveRequestModel(requested: unknown, provider: AiPlayerProviderConfig): string {
  if (typeof requested !== "string" || requested.trim().length === 0) {
    return provider.model;
  }
  const candidate = requested.trim();
  const pattern = provider.id === "numes" ? NUMES_MODEL_PATTERN : OPENAI_MODEL_PATTERN;
  if (!pattern.test(candidate)) {
    throw new AiPlayerError(
      "invalid_response",
      provider.id === "numes"
        ? "モデル ID は author/model の形式で指定してください。"
        : `${PROVIDER_LABELS[provider.id]} のモデル ID は gpt-6.1-sol のような形式で指定してください。`,
      400,
    );
  }
  return candidate;
}

/**
 * Per-cost-centre request accounting.
 *
 * A signed-in user is the key; the cap bounds how much of the operator's
 * balance one account can spend, independently of the provider's own limits.
 * Reset is a rolling UTC day rather than a sliding window because the intent is
 * "don't let one account run the balance down overnight".
 */
const dailyUsage = new Map<string, { day: string; count: number }>();
const DAILY_USAGE_TRACKED_USERS = 512;

function utcDay(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

/**
 * Reserves one request for `userId`.
 *
 * Returns `null` when allowed, or the seconds until the cap resets.
 */
export function reserveDailyRequest(
  userId: string,
  cap: number,
  nowMs: number = Date.now(),
): number | null {
  if (cap <= 0) return null;
  const day = utcDay(nowMs);
  const entry = dailyUsage.get(userId);
  if (!entry || entry.day !== day) {
    dailyUsage.delete(userId);
    dailyUsage.set(userId, { day, count: 0 });
  }
  while (dailyUsage.size > DAILY_USAGE_TRACKED_USERS) {
    const oldest = dailyUsage.keys().next();
    if (oldest.done) break;
    dailyUsage.delete(oldest.value);
  }
  const current = dailyUsage.get(userId) as { day: string; count: number };
  if (current.count >= cap) {
    const nextDayMs = Date.parse(`${day}T00:00:00.000Z`) + 24 * 60 * 60 * 1000;
    return Math.max(1, Math.ceil((nextDayMs - nowMs) / 1000));
  }
  current.count += 1;
  return null;
}

/**
 * Extracts the assistant text from a chat-completions response.
 *
 * Tolerates the usual provider drift (string content, array of parts, a
 * `choices[0].message.reasoning` reasoning model, or a bare `output_text`).
 */
export function extractAssistantText(body: unknown): string {
  if (!body || typeof body !== "object") return "";
  const record = body as Record<string, unknown>;
  const choices = Array.isArray(record.choices) ? record.choices : [];
  for (const choice of choices) {
    if (!choice || typeof choice !== "object") continue;
    const message = (choice as Record<string, unknown>).message;
    if (!message || typeof message !== "object") continue;
    const content = (message as Record<string, unknown>).content;
    if (typeof content === "string" && content.trim().length > 0) {
      return content;
    }
    if (Array.isArray(content)) {
      const parts = content
        .map((part) => {
          if (typeof part === "string") return part;
          if (part && typeof part === "object" && typeof (part as Record<string, unknown>).text === "string") {
            return (part as Record<string, unknown>).text as string;
          }
          return "";
        })
        .join("");
      if (parts.trim().length > 0) return parts;
    }
    const reasoning = (message as Record<string, unknown>).reasoning;
    if (typeof reasoning === "string" && reasoning.trim().length > 0) {
      return reasoning;
    }
  }
  const outputText = record.output_text;
  return typeof outputText === "string" ? outputText : "";
}

export interface ChatCompletionRequest {
  model: string;
  messages: AiChatMessage[];
  temperature?: number;
  max_tokens?: number;
  /** OpenAI reasoning models reject `max_tokens` and want this instead. */
  max_completion_tokens?: number;
  /** OpenAI only: how hard a thinking model should reason before answering. */
  reasoning_effort?: ReasoningEffort;
}

/**
 * Whether a model needs the OpenAI reasoning-model parameter rules.
 *
 * The GPT-5/GPT-6 families and the o-series reject `max_tokens` and
 * `temperature` on Chat Completions: a request that sends them fails with
 * `400 unsupported_parameter`, which would make every round fail.
 * `max_completion_tokens` replaces the former and the sampling controls are
 * simply omitted.
 */
function isOpenAiReasoningModel(model: string): boolean {
  return /^(?:gpt-[5-9]|o[1-9])(?:[.-]|$)/i.test(model.trim());
}

/**
 * Builds the provider request body. Exported for tests.
 *
 * Pass `providerId: "openai"` to apply OpenAI's parameter rules; the default
 * keeps the existing Numes shape (`temperature` + `max_tokens`).
 */
export function buildChatCompletionRequest(
  model: string,
  messages: AiChatMessage[],
  options: {
    maxTokens?: number;
    providerId?: AiPlayerProviderId;
    reasoningEffort?: ReasoningEffort;
  } = {},
): ChatCompletionRequest {
  const maxTokens = options.maxTokens ?? 400;
  if (options.providerId === "openai") {
    const reasoning = isOpenAiReasoningModel(model);
    const base: ChatCompletionRequest = {
      model,
      messages,
      // Reasoning tokens share the completion budget, so a cap sized for the
      // JSON answer alone would come back empty (`finish_reason: "length"`).
      // A cap is not billed unless used, so the reasoning models get headroom.
      max_completion_tokens: reasoning ? Math.max(maxTokens, 2_000) : maxTokens,
    };
    if (reasoning) {
      // Forward an explicit effort as-is, including "low": GPT-6 models
      // default to medium, so dropping "low" silently ran every round at
      // medium (Codex review on PR #71, 2026-12-22).
      if (options.reasoningEffort) {
        base.reasoning_effort = options.reasoningEffort;
      } else if (!options.reasoningEffort && /luna/i.test(model)) {
        // Luna accepts "none" and answers a tiny JSON decision far faster
        // without hidden reasoning; measured live 2026-12-22.
        base.reasoning_effort = "none";
      }
      return base;
    }
    // Non-reasoning GPT models (gpt-4.1, gpt-4o …) still accept temperature.
    base.temperature = 0.3;
    return base;
  }
  return {
    model,
    messages,
    // Low temperature: the agent should follow the plan, not improvise.
    temperature: 0.3,
    // The reply is a small JSON object; 400 tokens is generous headroom and
    // caps worst-case spend per request on paid models. Vision rounds get a bit
    // more because the model tends to reason about the image before answering,
    // and a truncated reply would arrive as invalid JSON.
    max_tokens: maxTokens,
  };
}

/**
 * Lifts the multimodal content into the message shape the provider expects.
 *
 * `AiChatMessage.content` is typed as a string for the text-only case; the
 * provider accepts an array of parts, so the cast is confined here.
 */
function toChatMessage(role: "system" | "user" | "assistant", content: AiMessageContent): AiChatMessage {
  return { role, content: content as unknown as string };
}

/** Builds the provider request for either mode. Exported for tests. */
export function buildRequestForMode(
  mode: AiPlayerMode,
  model: string,
  observation: AiPlayerObservation,
  visionSupported: boolean,
  options: { providerId?: AiPlayerProviderId; reasoningEffort?: ReasoningEffort } = {},
): ChatCompletionRequest {
  const systemPrompt = mode === "chat" ? AI_PLAYER_CHAT_SYSTEM_PROMPT : AI_PLAYER_SYSTEM_PROMPT;
  const text = buildObservationText(observation);
  const frame = visionSupported ? observation.frame?.dataUrl : undefined;
  return buildChatCompletionRequest(
    model,
    [
      toChatMessage("system", systemPrompt),
      toChatMessage("user", buildUserContent(text, frame)),
    ],
    {
      // Vision rounds get a bit more room because the model tends to reason
      // about the image before answering, and a truncated reply is invalid JSON.
      // Reasoning GPT models also spend part of this budget on hidden thinking.
      maxTokens: frame ? 350 : (options.providerId === "openai" ? 400 : 250),
      providerId: options.providerId,
      reasoningEffort: options.reasoningEffort,
    },
  );
}

export interface ResponsesRequest {
  model: string;
  instructions: string;
  input: Array<{
    role: "user";
    content: Array<
      | { type: "input_text"; text: string }
      | { type: "input_image"; image_url: string }
    >;
  }>;
  stream: true;
  max_output_tokens: number;
  reasoning: { effort: "low" };
}

/**
 * Builds a Responses API request (JarvisAI / OpenMinds / STEYG).
 *
 * Those relays reject chat completions and require streaming, so the shape
 * differs: system prompt in `instructions`, the frame as an `input_image`
 * part. Reasoning is pinned low — a round wants a tiny JSON decision fast.
 */
export function buildResponsesRequestForMode(
  mode: AiPlayerMode,
  model: string,
  observation: AiPlayerObservation,
  visionSupported: boolean,
): ResponsesRequest {
  const text = buildObservationText(observation);
  const frame = visionSupported ? observation.frame?.dataUrl : undefined;
  return {
    model,
    instructions: mode === "chat" ? AI_PLAYER_CHAT_SYSTEM_PROMPT : AI_PLAYER_SYSTEM_PROMPT,
    input: [{
      role: "user",
      content: [
        { type: "input_text", text },
        ...(frame ? [{ type: "input_image" as const, image_url: frame }] : []),
      ],
    }],
    stream: true,
    // Reasoning tokens share the budget; 2,000 matches the chat path's floor.
    max_output_tokens: 2_000,
    reasoning: { effort: "low" },
  };
}

/**
 * Extracts assistant text (and usage) from a Responses API payload.
 *
 * Handles both shapes the relays return: a streamed SSE body
 * (`response.output_text.delta` events, ending in `response.completed`) and a
 * plain JSON response object (`output[].content[].text` / `output_text`).
 * Returns empty text when nothing usable is present.
 */
export function extractResponsesText(body: string): UpstreamResult {
  let text = "";
  let usage: UpstreamResult["usage"];
  const readUsage = (record: Record<string, unknown>): void => {
    const u = record.usage;
    if (u && typeof u === "object") {
      const ur = u as Record<string, unknown>;
      const input = Number(ur.input_tokens);
      const output = Number(ur.output_tokens);
      if (Number.isFinite(input)) usage = { inputTokens: input, outputTokens: output };
    }
  };
  const readResponseObject = (record: Record<string, unknown>): string => {
    readUsage(record);
    if (typeof record.output_text === "string" && record.output_text.trim()) {
      return record.output_text;
    }
    const output = Array.isArray(record.output) ? record.output : [];
    const parts: string[] = [];
    for (const item of output) {
      if (!item || typeof item !== "object") continue;
      const content = (item as Record<string, unknown>).content;
      if (!Array.isArray(content)) continue;
      for (const part of content) {
        if (part && typeof part === "object"
          && typeof (part as Record<string, unknown>).text === "string") {
          parts.push((part as Record<string, unknown>).text as string);
        }
      }
    }
    return parts.join("");
  };

  const trimmed = body.trim();
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      return { text: readResponseObject(parsed), usage };
    } catch {
      // Fall through to SSE parsing.
    }
  }
  for (const line of body.split(/\r?\n/)) {
    const data = line.startsWith("data:") ? line.slice(5).trim() : "";
    if (!data || data === "[DONE]") continue;
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(data) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (event.type === "response.output_text.delta" && typeof event.delta === "string") {
      text += event.delta;
    } else if (event.type === "response.completed" || event.type === "response.incomplete") {
      const response = event.response;
      if (response && typeof response === "object") {
        const full = readResponseObject(response as Record<string, unknown>);
        if (full.trim()) text = full;
      }
    } else if (event.type === "error" || event.type === "response.failed") {
      const response = event.response;
      const detail = describeUpstreamError(
        response && typeof response === "object" ? response : event, "",
      );
      throw new AiPlayerError(
        "upstream_error",
        detail ? `AI プロバイダがリクエストを拒否しました: ${detail}` : "AI プロバイダがリクエストを拒否しました。",
        502,
      );
    }
  }
  return { text, usage };
}

export interface DecideDependencies {
  fetchImpl?: typeof fetch;
  now?: () => number;
  config?: AiPlayerConfig;
  /** Overrides the provider deadline (tests only). */
  timeoutMs?: number;
}

/**
 * Turns the provider's error body into one short line a visitor can read.
 *
 * The status alone is useless ("HTTP 400" says nothing about *which* field the
 * gateway refused), but the raw body can echo the request and would be a way to
 * exfiltrate anything the server put in it. So: only `error.message` /
 * `error.metadata.error_type` / a plain `message`, stripped of control
 * characters, of the key, and of the data URL, then clipped.
 */
export function describeUpstreamError(body: unknown, apiKey: string): string {
  const readString = (value: unknown): string =>
    typeof value === "string" ? value : "";

  let detail = "";
  let errorType = "";
  if (body && typeof body === "object") {
    const record = body as Record<string, unknown>;
    const error = record.error;
    if (typeof error === "string") {
      detail = error;
    } else if (error && typeof error === "object") {
      const errorRecord = error as Record<string, unknown>;
      detail = readString(errorRecord.message);
      const metadata = errorRecord.metadata;
      if (metadata && typeof metadata === "object") {
        errorType = readString((metadata as Record<string, unknown>).error_type);
      }
      errorType = errorType || readString(errorRecord.type) || readString(errorRecord.code);
    }
    if (!detail) detail = readString(record.message) || readString(record.detail);
  } else if (typeof body === "string") {
    detail = body;
  }

  const scrub = (value: string): string => {
    let text = value;
    if (apiKey) text = text.split(apiKey).join("[key]");
    // A data URL in an echoed request would be megabytes of base64.
    text = text.replace(/data:[^\s"']{0,64};base64,[A-Za-z0-9+/=]+/g, "[image]");
    // Control characters (including newlines) would break the single log line.
    text = text.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
    return text.slice(0, 200);
  };

  const message = scrub(detail);
  const type = scrub(errorType);
  if (message && type && !message.includes(type)) return `${message} (${type})`;
  return message || type;
}

/** Maps an upstream status to the code the UI switches on. */
function errorCodeForStatus(status: number): AiPlayerErrorCode {
  if (status === 413) return "frame_too_large";
  if (status === 401 || status === 403) return "upstream_error";
  if (status === 402) return "budget_exceeded";
  return "upstream_error";
}

/** One provider call: the body that goes out and the parsed response text. */
interface UpstreamResult {
  text: string;
  usage?: { inputTokens?: number; outputTokens?: number };
}

async function callProvider(
  body: string,
  provider: AiPlayerProviderConfig,
  fetchImpl: typeof fetch,
  timeoutMs: number,
  model: string,
): Promise<UpstreamResult> {
  const controller = new AbortController();
  const startedAt = Date.now();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  let response: Response;
  try {
    const isResponses = provider.transport === "responses";
    response = await fetchImpl(`${provider.baseUrl}${isResponses ? "/responses" : "/chat/completions"}`, {
      method: "POST",
      headers: {
        // Authorization is the only place the key appears: no logging, no
        // query string, no error text.
        Authorization: `Bearer ${provider.apiKey}`,
        "Content-Type": "application/json",
        Accept: provider.transport === "responses" ? "text/event-stream" : "application/json",
      },
      body,
      signal: controller.signal,
    });
  } catch (error) {
    const aborted = error instanceof Error && error.name === "AbortError";
    if (aborted) {
      const waitedMs = Date.now() - startedAt;
      const seconds = Math.max(1, Math.round(waitedMs / 1000));
      throw new AiPlayerError(
        "upstream_timeout",
        `AI プロバイダの応答が ${seconds} 秒以内に返りませんでした(モデル: ${model})。`
          + "このモデルは応答が遅い可能性があります。別のモデルを選ぶか、時間をおいて再試行してください。",
        504,
        undefined,
        { waitedMs, model },
      );
    }
    throw new AiPlayerError(
      "upstream_error",
      "AI プロバイダに接続できませんでした。通信経路を確認してください。",
      502,
    );
  } finally {
    clearTimeout(timeout);
  }

  if (!response.ok) {
    const upstreamRetry = Number(response.headers.get("retry-after"));
    if (response.status === 429) {
      throw new AiPlayerError(
        "rate_limited",
        "AI プロバイダ側でリクエストが制限されています。しばらく待って再試行します。",
        429,
        Number.isFinite(upstreamRetry) && upstreamRetry > 0 ? upstreamRetry : 20,
      );
    }
    // The provider names the field it rejected; without that line a 400 is
    // indistinguishable from any other 400 and cannot be fixed.
    const errorText = await response.text().catch(() => "");
    let errorBody: unknown = errorText;
    try { errorBody = JSON.parse(errorText); } catch { /* plain text / SSE */ }
    const detail = describeUpstreamError(errorBody, provider.apiKey);
    const code = errorCodeForStatus(response.status);
    const head = code === "frame_too_large"
      ? "画面データが大きすぎるため AI プロバイダに拒否されました"
      : code === "budget_exceeded"
        ? "AI プロバイダの残高が不足しています"
        : "AI プロバイダがリクエストを拒否しました";
    throw new AiPlayerError(
      code,
      detail
        ? `${head} (HTTP ${response.status}): ${detail}`
        : `${head} (HTTP ${response.status})。`,
      502,
    );
  }

  if (provider.transport === "responses") {
    // Streamed SSE (or a plain JSON response object from some relays).
    const rawBody = await response.text();
    const result = extractResponsesText(rawBody);
    if (!result.text.trim()) {
      throw new AiPlayerError("invalid_response", "AI プロバイダから空の応答が返りました。", 502);
    }
    return result;
  }

  let parsed: unknown;
  try {
    parsed = await response.json();
  } catch {
    throw new AiPlayerError("invalid_response", "AI プロバイダから JSON 以外の応答が返りました。", 502);
  }

  const text = extractAssistantText(parsed);
  if (!text.trim()) {
    throw new AiPlayerError("invalid_response", "AI プロバイダから空の応答が返りました。", 502);
  }

  const usageRecord = parsed && typeof parsed === "object" && (parsed as Record<string, unknown>).usage
    ? (parsed as Record<string, unknown>).usage as Record<string, unknown>
    : null;
  const usage = usageRecord
    ? {
      inputTokens: Number(usageRecord.prompt_tokens),
      outputTokens: Number(usageRecord.completion_tokens),
    }
    : undefined;

  return {
    text,
    usage: usage && Number.isFinite(usage.inputTokens) ? usage : undefined,
  };
}

/**
 * Runs one decision round-trip.
 *
 * Throws `AiPlayerError` for anything the UI should explain in words: missing
 * key, rate limit, upstream failure, or an unusable reply.
 */
export async function requestAiPlayerDecision(
  request: AiPlayerDecideRequest,
  userId: string,
  deps: DecideDependencies = {},
): Promise<AiPlayerDecideResponse> {
  const config = deps.config ?? resolveAiPlayerConfig();
  const now = deps.now ?? Date.now;
  const fetchImpl = deps.fetchImpl ?? fetch;

  // The provider decides which key, base URL and model apply, so a missing key
  // on one service does not disable the other (Numes vs OpenAI / GPT).
  const provider = resolveRequestProvider(request?.provider, config);

  const observation = sanitizeObservation(request?.observation);
  const model = resolveRequestModel(request?.model, provider);
  const mode: AiPlayerMode = request?.mode === "chat" ? "chat" : "auto";
  const buildOptions = { providerId: provider.id, reasoningEffort: provider.reasoningEffort };

  const retryAfterSeconds = reserveDailyRequest(userId, config.dailyRequestCap, now());
  if (retryAfterSeconds !== null) {
    throw new AiPlayerError(
      "rate_limited",
      "このアカウントの 1 日あたりの AI リクエスト上限に達しました。",
      429,
      retryAfterSeconds,
    );
  }

  const visionSupported = modelSupportsVision(model);
  const buildBody = (obs: AiPlayerObservation, vision: boolean): string => JSON.stringify(
    provider.transport === "responses"
      ? buildResponsesRequestForMode(mode, model, obs, vision)
      : buildRequestForMode(mode, model, obs, vision, buildOptions),
  );
  const requestBody = buildBody(observation, visionSupported);
  const hasFrame = visionSupported && Boolean(observation.frame);
  const timeoutMs = deps.timeoutMs ?? resolveRequestTimeoutMs();

  try {
    const { text, usage } = await callProvider(
      requestBody, provider, fetchImpl, timeoutMs, model,
    );
    // The client parses and validates the JSON shape (it owns the action table);
    // here only the raw text travels back, with usage for the UI.
    return { raw: text, usage };
  } catch (error) {
    // A model the allowlist believes in can still refuse images (wrong
    // endpoint, a provider that lost vision, a rejected data URL). Retrying
    // without the picture turns a dead session into a playable one, and the
    // flag tells the UI to say so instead of silently going blind.
    if (!hasFrame || !(error instanceof AiPlayerError)) throw error;
    if (error.code !== "upstream_error") throw error;
    const textOnly = buildBody({ ...observation, frame: undefined }, false);
    const { text, usage } = await callProvider(
      textOnly, provider, fetchImpl, timeoutMs, model,
    );
    return { raw: text, usage, droppedFrame: true };
  }
}

/**
 * Chat-mode round-trip: the visitor's message plus the current frame.
 *
 * Shares the transport with the auto loop so both modes behave identically on
 * errors, caps and timeouts; only the prompt and the presence of an instruction
 * differ.
 */
export async function requestAiPlayerChat(
  request: AiPlayerChatRequest,
  userId: string,
  deps: DecideDependencies = {},
): Promise<AiPlayerDecideResponse> {
  const message = sanitizeField(request?.message, 600);
  if (!message) {
    throw new AiPlayerError("invalid_response", "チャットのメッセージが空です。", 400);
  }
  const observation = sanitizeObservation(request?.observation);
  // The chat message is the instruction for this round; `instruction` in the
  // body is a convenience for callers that only have one field.
  const withInstruction: AiPlayerObservation = {
    ...observation,
    instruction: message,
    conversation: sanitizeObservation({ conversation: request.conversation }).conversation,
    frame: request.includeFrame === false ? undefined : observation.frame,
  };
  const config = deps.config ?? resolveAiPlayerConfig();
  return requestAiPlayerDecision(
    { observation: withInstruction, model: request.model, provider: request.provider, mode: "chat" },
    userId,
    { ...deps, config },
  );
}

export const aiPlayerInternals = {
  utcDay,
  dailyUsage,
  clearUsage: () => dailyUsage.clear(),
  ALLOWED_MODEL_PATTERN,
  NUMES_MODEL_PATTERN,
  OPENAI_MODEL_PATTERN,
};
