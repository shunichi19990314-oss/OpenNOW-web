import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { buildObservationText } from "@shared/aiPlayerPrompt";
import {
  AiPlayerError,
  buildChatCompletionRequest,
  describeUpstreamError,
  resolveRequestTimeoutMs,
  buildRequestForMode,
  modelSupportsVision,
  requestAiPlayerChat,
  sanitizeFrame,
  describeAiPlayerStatus,
  extractAssistantText,
  aiPlayerInternals,
  requestAiPlayerDecision,
  reserveDailyRequest,
  resolveAiPlayerConfig,
  resolveRequestModel,
  resolveRequestProvider,
  sanitizeObservation,
} from "./aiPlayer";
import type { AiPlayerConfig, AiPlayerProviderConfig } from "./aiPlayer";

const NUMES: AiPlayerProviderConfig = {
  id: "numes",
  apiKey: "sk-test-key",
  baseUrl: "https://api.numes.ai/api/v1",
  model: "z-ai/glm-5.3",
};

const OPENAI: AiPlayerProviderConfig = {
  id: "openai",
  apiKey: "sk-openai-test",
  baseUrl: "https://api.openai.com/v1",
  model: "gpt-5.4-mini",
};

const CONFIG: AiPlayerConfig = {
  providers: [NUMES, { ...OPENAI, apiKey: "" }],
  dailyRequestCap: 0,
};

/** Config with both providers keyed (Numes stays the default). */
const BOTH_CONFIG: AiPlayerConfig = {
  providers: [NUMES, OPENAI],
  dailyRequestCap: 0,
};

/** Config with only OpenAI configured. */
const OPENAI_ONLY_CONFIG: AiPlayerConfig = {
  providers: [{ ...NUMES, apiKey: "" }, OPENAI],
  dailyRequestCap: 0,
};

const OBSERVATION = {
  game: "Test Game",
  elapsedSeconds: 42,
  availableActions: ["a", "b"],
};

function fakeResponse(body: unknown, init: { status?: number; headers?: Record<string, string> } = {}): Response {
  const status = init.status ?? 200;
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(init.headers ?? {}),
    json: async () => body,
    text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
  } as unknown as Response;
}

describe("AI player configuration", () => {
  it("reads the key, base URL and model from the environment", () => {
    const config = resolveAiPlayerConfig({
      NUMES_API_KEY: "  sk-env  ",
      NUMES_BASE_URL: "https://proxy.example/api/v1/",
      AI_PLAYER_MODEL: "deepseek/deepseek-v4.1-flash",
      AI_PLAYER_DAILY_REQUESTS: "25",
    } as NodeJS.ProcessEnv);
    const numes = config.providers.find((provider) => provider.id === "numes")!;
    expect(numes.apiKey).toBe("sk-env");
    // Trailing slash removed so "/chat/completions" does not double up.
    expect(numes.baseUrl).toBe("https://proxy.example/api/v1");
    expect(numes.model).toBe("deepseek/deepseek-v4.1-flash");
    expect(config.dailyRequestCap).toBe(25);
  });

  it("reads the OpenAI key, base URL, model and reasoning effort", () => {
    const config = resolveAiPlayerConfig({
      OPENAI_API_KEY: " sk-openai ",
      OPENAI_BASE_URL: "https://gateway.example/v1/",
      AI_PLAYER_OPENAI_MODEL: "gpt-6.2-sol",
      AI_PLAYER_OPENAI_REASONING_EFFORT: "Medium",
    } as NodeJS.ProcessEnv);
    const openai = config.providers.find((provider) => provider.id === "openai")!;
    expect(openai.apiKey).toBe("sk-openai");
    expect(openai.baseUrl).toBe("https://gateway.example/v1");
    expect(openai.model).toBe("gpt-6.2-sol");
    expect(openai.reasoningEffort).toBe("medium");
    // A typo must not be forwarded to the provider as an invalid enum.
    const bad = resolveAiPlayerConfig({ AI_PLAYER_OPENAI_REASONING_EFFORT: "turbo" } as NodeJS.ProcessEnv);
    expect(bad.providers.find((provider) => provider.id === "openai")!.reasoningEffort).toBeUndefined();
  });

  it("defaults Numes and OpenAI to their official endpoints and models", () => {
    const config = resolveAiPlayerConfig({} as NodeJS.ProcessEnv);
    const numes = config.providers.find((provider) => provider.id === "numes")!;
    const openai = config.providers.find((provider) => provider.id === "openai")!;
    expect(numes.baseUrl).toBe("https://api.numes.ai/api/v1");
    expect(numes.model).toBe("z-ai/glm-5.3");
    expect(openai.baseUrl).toBe("https://api.openai.com/v1");
    expect(openai.model).toBe("gpt-5.4-mini");
  });

  it("reports the key as missing when neither provider is keyed", () => {
    const config = resolveAiPlayerConfig({} as NodeJS.ProcessEnv);
    const status = describeAiPlayerStatus(config);
    expect(status.configured).toBe(false);
    expect(status.reason).toBe("missing_key");
    // The status payload is served to the browser: it must never carry secrets.
    expect(JSON.stringify(status)).not.toContain("apiKey");
    expect(JSON.stringify(status)).not.toContain("sk-");
  });

  it("is configured by an OpenAI key alone and lists GPT models", () => {
    const config = resolveAiPlayerConfig({ OPENAI_API_KEY: "sk-openai" } as NodeJS.ProcessEnv);
    const status = describeAiPlayerStatus(config);
    expect(status.configured).toBe(true);
    expect(status.provider).toBe("openai");
    expect(status.model).toBe("gpt-5.4-mini");
    expect(status.baseUrl).toBe("https://api.openai.com/v1");
    expect(status.vision).toBe(true);
    const providers = Object.fromEntries(status.providers.map((entry) => [entry.provider, entry]));
    expect(providers.numes.configured).toBe(false);
    expect(providers.openai.configured).toBe(true);
    // Only offered models come back, and every one of them can read images.
    expect(status.models.map((model) => model.id)).toContain("gpt-5.4-mini");
    expect(status.models.every((model) => model.provider === "openai")).toBe(true);
    expect(status.models.every((model) => model.vision)).toBe(true);
  });

  it("keeps Numes as the default when both keys are set, and offers both model lists", () => {
    const config = resolveAiPlayerConfig({
      NUMES_API_KEY: "sk-numes",
      OPENAI_API_KEY: "sk-openai",
    } as NodeJS.ProcessEnv);
    const status = describeAiPlayerStatus(config);
    expect(status.provider).toBe("numes");
    expect(status.model).toBe("z-ai/glm-5.3");
    expect(status.providers.filter((entry) => entry.configured).map((entry) => entry.provider))
      .toEqual(["numes", "openai"]);
    const providerIds = new Set(status.models.map((model) => model.provider));
    expect(providerIds.has("numes")).toBe(true);
    expect(providerIds.has("openai")).toBe(true);
  });

  it("treats a negative or unparsable cap as unlimited", () => {
    for (const raw of ["-5", "abc", ""]) {
      const config = resolveAiPlayerConfig({ AI_PLAYER_DAILY_REQUESTS: raw } as NodeJS.ProcessEnv);
      expect(config.dailyRequestCap).toBe(0);
    }
  });
});

describe("AI player request validation", () => {
  it("bounds every observation field", () => {
    const observation = sanitizeObservation({
      game: "x".repeat(500),
      elapsedSeconds: Number.POSITIVE_INFINITY,
      plan: "y".repeat(5_000),
      signals: Array.from({ length: 40 }, (_, index) => `signal-${index}`),
      availableActions: Array.from({ length: 100 }, (_, index) => `action-${index}`),
    });
    expect(observation.game.length).toBeLessThanOrEqual(120);
    expect(observation.elapsedSeconds).toBe(0);
    expect(observation.plan?.length).toBeLessThanOrEqual(400);
    expect(observation.signals?.length).toBe(6);
    expect(observation.availableActions.length).toBe(40);
  });

  it("rejects a non-object observation", () => {
    expect(() => sanitizeObservation(null)).toThrow(AiPlayerError);
  });

  it("accepts author/model ids and refuses anything else", () => {
    expect(resolveRequestModel("deepseek/deepseek-v4.1-flash", NUMES)).toBe("deepseek/deepseek-v4.1-flash");
    expect(resolveRequestModel(undefined, NUMES)).toBe(NUMES.model);
    // A URL or a path traversal must not be passable as a model id.
    for (const bad of ["https://evil.example/x", "..", "../admin", "model only", "a/b/c"]) {
      expect(() => resolveRequestModel(bad, NUMES)).toThrow(AiPlayerError);
    }
  });

  it("accepts bare GPT model ids on OpenAI and refuses Numes-style ones", () => {
    expect(resolveRequestModel("gpt-5.4-mini", OPENAI)).toBe("gpt-5.4-mini");
    expect(resolveRequestModel(undefined, OPENAI)).toBe(OPENAI.model);
    // `author/model` is a Numes id; OpenAI must not receive one.
    for (const bad of ["z-ai/glm-5.3", "https://evil.example/x", "..", "model only"]) {
      expect(() => resolveRequestModel(bad, OPENAI)).toThrow(AiPlayerError);
    }
  });

  it("picks the provider from the request and refuses one without a key", () => {
    expect(resolveRequestProvider("openai", BOTH_CONFIG).id).toBe("openai");
    expect(resolveRequestProvider(undefined, BOTH_CONFIG).id).toBe("numes");
    expect(resolveRequestProvider(undefined, OPENAI_ONLY_CONFIG).id).toBe("openai");
    // A provider whose key is missing must say which variable is unset, not
    // fall through to the other provider's key.
    expect(() => resolveRequestProvider("openai", CONFIG)).toThrow(/OPENAI_API_KEY/);
    expect(() => resolveRequestProvider("numes", OPENAI_ONLY_CONFIG)).toThrow(/NUMES_API_KEY/);
    expect(() => resolveRequestProvider("evil", BOTH_CONFIG)).toThrow(AiPlayerError);
  });

  it("builds a bounded chat request", () => {
    const request = buildChatCompletionRequest("z-ai/glm-5.3", [{ role: "user", content: "hi" }]);
    expect(request.model).toBe("z-ai/glm-5.3");
    expect(request.max_tokens).toBe(400);
  });

  it("uses OpenAI parameter names and drops the controls reasoning models reject", () => {
    const messages = [{ role: "user" as const, content: "hi" }];
    // GPT-5/GPT-6 reject max_tokens and temperature on Chat Completions.
    const reasoning = buildChatCompletionRequest("gpt-5.4-mini", messages, { providerId: "openai" });
    expect(reasoning.max_tokens).toBeUndefined();
    expect(reasoning.temperature).toBeUndefined();
    // Reasoning tokens share the budget, so it is raised above the Numes cap.
    expect(reasoning.max_completion_tokens).toBeGreaterThanOrEqual(2_000);
    expect(reasoning.reasoning_effort).toBeUndefined();

    // An explicit effort other than the default is forwarded.
    const withEffort = buildChatCompletionRequest("gpt-6.2-sol", messages, {
      providerId: "openai",
      reasoningEffort: "high",
    });
    expect(withEffort.reasoning_effort).toBe("high");

    // "low" is forwarded too: GPT-6 defaults to medium, so dropping it
    // would silently run at medium.
    const withLow = buildChatCompletionRequest("gpt-6-luna", messages, {
      providerId: "openai",
      reasoningEffort: "low",
    });
    expect(withLow.reasoning_effort).toBe("low");

    // Older non-reasoning GPT models still take temperature.
    const legacy = buildChatCompletionRequest("gpt-4.1-mini", messages, { providerId: "openai" });
    expect(legacy.temperature).toBe(0.3);
    expect(legacy.max_completion_tokens).toBe(400);
    expect(legacy.max_tokens).toBeUndefined();
  });
});

describe("AI player daily cap", () => {
  beforeEach(() => {
    aiPlayerInternals.clearUsage();
  });

  it("is unlimited when the cap is zero", () => {
    for (let index = 0; index < 50; index += 1) {
      expect(reserveDailyRequest("user", 0, Date.UTC(2026, 0, 1, 12))).toBeNull();
    }
  });

  it("counts per user and reports the reset in seconds", () => {
    const now = Date.UTC(2026, 0, 1, 23, 0, 0);
    expect(reserveDailyRequest("alice", 1, now)).toBeNull();
    const retryAfter = reserveDailyRequest("alice", 1, now);
    expect(retryAfter).toBe(3_600);
    // A different account is unaffected.
    expect(reserveDailyRequest("bob", 1, now)).toBeNull();
  });

  it("resets on the next UTC day", () => {
    const day1 = Date.UTC(2026, 0, 1, 12);
    expect(reserveDailyRequest("alice", 1, day1)).toBeNull();
    expect(reserveDailyRequest("alice", 1, day1)).not.toBeNull();
    expect(reserveDailyRequest("alice", 1, day1 + 24 * 60 * 60 * 1000)).toBeNull();
  });
});

describe("assistant text extraction", () => {
  it("reads the usual message shapes", () => {
    expect(extractAssistantText({ choices: [{ message: { content: "hello" } }] })).toBe("hello");
    expect(extractAssistantText({
      choices: [{ message: { content: [{ type: "text", text: "par" }, { text: "ts" }] } }],
    })).toBe("parts");
    expect(extractAssistantText({ choices: [{ message: { reasoning: "thought" } }] })).toBe("thought");
    expect(extractAssistantText({ output_text: "bare" })).toBe("bare");
    expect(extractAssistantText(null)).toBe("");
    expect(extractAssistantText({ choices: [] })).toBe("");
  });
});

describe("AI player proxy round trip", () => {
  it("sends the key only in the Authorization header and returns the raw text", async () => {
    const fetchImpl = vi.fn(async () => fakeResponse({
      choices: [{ message: { content: '{"plan":"attack","actions":[{"action":"a"}]}' } }],
      usage: { prompt_tokens: 11, completion_tokens: 7 },
    }));

    const result = await requestAiPlayerDecision(
      { observation: OBSERVATION },
      "user-1",
      { fetchImpl: fetchImpl as unknown as typeof fetch, config: CONFIG, now: () => 0 },
    );

    expect(result.raw).toContain("attack");
    expect(result.usage).toEqual({ inputTokens: 11, outputTokens: 7 });

    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.numes.ai/api/v1/chat/completions");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer sk-test-key");
    // The key must not leak into the URL or body.
    expect(url).not.toContain("sk-test-key");
    expect(String(init.body)).not.toContain("sk-test-key");
  });

  it("routes a GPT round to OpenAI with the OpenAI key and parameter shape", async () => {
    const fetchImpl = vi.fn(async () => fakeResponse({
      choices: [{ message: { content: '{"plan":"open door","actions":[{"action":"a"}]}' } }],
      usage: { prompt_tokens: 5, completion_tokens: 3 },
    }));

    const result = await requestAiPlayerDecision(
      { observation: OBSERVATION, provider: "openai", model: "gpt-6.2-sol" },
      "user-openai",
      { fetchImpl: fetchImpl as unknown as typeof fetch, config: BOTH_CONFIG, now: () => 0 },
    );

    expect(result.raw).toContain("open door");
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.openai.com/v1/chat/completions");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer sk-openai-test");
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(body.model).toBe("gpt-6.2-sol");
    expect(body.max_completion_tokens).toBeDefined();
    expect(body.max_tokens).toBeUndefined();
    expect(body.temperature).toBeUndefined();
    // The Numes key must never be sent to OpenAI (or vice versa).
    expect(String(init.body)).not.toContain("sk-test-key");
    expect(String(init.body)).not.toContain("sk-openai-test");
  });

  it("uses OpenAI when it is the only keyed provider, without the browser naming it", async () => {
    const fetchImpl = vi.fn(async () => fakeResponse({
      choices: [{ message: { content: '{"actions":[{"action":"a"}]}' } }],
    }));
    await requestAiPlayerDecision(
      { observation: OBSERVATION },
      "user-openai-only",
      { fetchImpl: fetchImpl as unknown as typeof fetch, config: OPENAI_ONLY_CONFIG, now: () => 0 },
    );
    const [url] = fetchImpl.mock.calls[0] as unknown as [string];
    expect(url).toBe("https://api.openai.com/v1/chat/completions");
  });

  it("says which key is missing instead of silently using the other provider", async () => {
    const fetchImpl = vi.fn();
    await expect(requestAiPlayerDecision(
      { observation: OBSERVATION, provider: "openai" },
      "user-missing",
      { fetchImpl: fetchImpl as unknown as typeof fetch, config: CONFIG },
    )).rejects.toMatchObject({ code: "missing_key", statusCode: 503 });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("routes a chat turn to OpenAI too", async () => {
    const fetchImpl = vi.fn(async () => fakeResponse({
      choices: [{ message: { content: '{"reply":"了解","actions":[]}' } }],
    }));
    await requestAiPlayerChat(
      { observation: OBSERVATION, message: "開けて", provider: "openai", includeFrame: false },
      "user-openai-chat",
      { fetchImpl: fetchImpl as unknown as typeof fetch, config: BOTH_CONFIG, now: () => 0 },
    );
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.openai.com/v1/chat/completions");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer sk-openai-test");
    expect(String(init.body)).toContain("開けて");
  });

  it("refuses to call the provider when no key is configured", async () => {
    const fetchImpl = vi.fn();
    await expect(requestAiPlayerDecision(
      { observation: OBSERVATION },
      "user-1",
      { fetchImpl: fetchImpl as unknown as typeof fetch, config: { providers: [{ ...NUMES, apiKey: "" }, { ...OPENAI, apiKey: "" }], dailyRequestCap: 0 } },
    )).rejects.toMatchObject({ code: "missing_key", statusCode: 503 });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("maps an upstream 429 to a rate-limit error with Retry-After", async () => {
    const fetchImpl = vi.fn(async () => fakeResponse({}, { status: 429, headers: { "retry-after": "17" } }));
    await expect(requestAiPlayerDecision(
      { observation: OBSERVATION },
      "user-1",
      { fetchImpl: fetchImpl as unknown as typeof fetch, config: CONFIG },
    )).rejects.toMatchObject({ code: "rate_limited", retryAfterSeconds: 17 });
  });

  it("relays only a scrubbed reason from the provider's error body", async () => {
    const fetchImpl = vi.fn(async () => fakeResponse(
      { error: "invalid api key sk-test-key" },
      { status: 401 },
    ));
    let failure: unknown;
    try {
      await requestAiPlayerDecision(
        { observation: OBSERVATION },
        "user-1",
        { fetchImpl: fetchImpl as unknown as typeof fetch, config: CONFIG },
      );
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(AiPlayerError);
    const message = (failure as AiPlayerError).message;
    // The key must never reach the visitor, even when the provider echoes it.
    expect(message).not.toContain("sk-test-key");
    expect(message).toContain("401");
    expect(message).toContain("invalid api key");
  });

  it("surfaces which field a 400 rejected", async () => {
    const fetchImpl = vi.fn(async () => fakeResponse(
      {
        error: {
          code: 400,
          message: "messages[0].content[1].image_url.url: unsupported media type",
          metadata: { error_type: "invalid_request" },
        },
      },
      { status: 400 },
    ));
    await expect(requestAiPlayerDecision(
      { observation: OBSERVATION },
      "user-1",
      { fetchImpl: fetchImpl as unknown as typeof fetch, config: CONFIG },
    )).rejects.toMatchObject({
      code: "upstream_error",
      statusCode: 502,
      message: expect.stringContaining("messages[0].content[1].image_url.url"),
    });
  });

  it("keeps the error text on one line and drops echoed image data", async () => {
    const detail = describeUpstreamError(
      {
        error: {
          message: `bad frame\n${"A".repeat(64)} data:image/jpeg;base64,${"B".repeat(500)}`,
          metadata: { error_type: "invalid_request" },
        },
      },
      "sk-test-key",
    );
    expect(detail).not.toContain("\n");
    expect(detail).not.toContain("BBBB");
    expect(detail).toContain("[image]");
    expect(detail).toContain("invalid_request");
    expect(detail.length).toBeLessThanOrEqual(240);
    expect(describeUpstreamError(null, "k")).toBe("");
  });

  it("retries text-only when the provider refuses the image", async () => {
    const calls: Array<{ body: Record<string, unknown> }> = [];
    const fetchImpl = vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      calls.push({ body });
      const messages = body.messages as Array<{ content: unknown }>;
      const isVision = Array.isArray(messages[1].content);
      if (isVision) {
        return fakeResponse(
          { error: { message: "messages[1].content[1].image_url.url: no endpoint accepts image input" } },
          { status: 400 },
        );
      }
      return fakeResponse({ choices: [{ message: { content: '{"plan":"walk","actions":[]}' } }] });
    });

    const result = await requestAiPlayerDecision(
      {
        observation: {
          ...OBSERVATION,
          frame: { dataUrl: "data:image/jpeg;base64,AAAA", width: 960, height: 540 },
        } as unknown as typeof OBSERVATION,
      },
      "user-1",
      {
        fetchImpl: fetchImpl as unknown as typeof fetch,
        config: { providers: [{ ...NUMES, model: "qwen/qwen3.8-27b" }, { ...OPENAI, apiKey: "" }], dailyRequestCap: 0 },
      },
    );

    expect(result.droppedFrame).toBe(true);
    expect(result.raw).toContain("walk");
    expect(calls).toHaveLength(2);
    const secondMessages = calls[1].body.messages as Array<{ content: unknown }>;
    expect(typeof secondMessages[1].content).toBe("string");
  });

  it("does not retry a text-only round, so a broken request is not billed twice", async () => {
    const fetchImpl = vi.fn(async () => fakeResponse({ error: { message: "no endpoint" } }, { status: 400 }));
    await expect(requestAiPlayerDecision(
      { observation: OBSERVATION },
      "user-1",
      { fetchImpl: fetchImpl as unknown as typeof fetch, config: CONFIG },
    )).rejects.toBeInstanceOf(AiPlayerError);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("waits long enough for a thinking model, and says how long it waited", async () => {
    // kimi-k3.1-pro's measured p90 to first token is ~40 s; the old 20 s cap
    // aborted calls that would have answered.
    expect(resolveRequestTimeoutMs({})).toBe(60_000);
    expect(resolveRequestTimeoutMs({ AI_PLAYER_TIMEOUT_MS: "90000" })).toBe(90_000);
    // A misconfigured value must not disable the deadline entirely.
    expect(resolveRequestTimeoutMs({ AI_PLAYER_TIMEOUT_MS: "0" })).toBe(5_000);
    expect(resolveRequestTimeoutMs({ AI_PLAYER_TIMEOUT_MS: "600000" })).toBe(180_000);

    // Simulate the abort path: the fetch rejects the way undici does.
    const fetchImpl = vi.fn(async () => {
      const abort = new Error("This operation was aborted");
      abort.name = "AbortError";
      throw abort;
    });
    let failure: AiPlayerError | null = null;
    try {
      await requestAiPlayerDecision(
        { observation: OBSERVATION, model: "moonshotai/kimi-k3.1-pro" },
        "user-timeout",
        {
          fetchImpl: fetchImpl as unknown as typeof fetch,
          config: CONFIG,
          timeoutMs: 1_500,
        },
      );
    } catch (error) {
      failure = error as AiPlayerError;
    }
    expect(failure?.code).toBe("upstream_timeout");
    expect(failure?.statusCode).toBe(504);
    // The message names the model and the wait, in Japanese.
    expect(failure?.message).toContain("moonshotai/kimi-k3.1-pro");
    expect(failure?.message).toMatch(/秒以内に返りませんでした/);
    expect(failure?.message).toMatch(/[\u3040-\u30ff]/);
    expect(failure?.toBody().model).toBe("moonshotai/kimi-k3.1-pro");
    expect(typeof failure?.toBody().waitedMs).toBe("number");
  });

  it("does not retry a timeout as text-only, which would double the wait", async () => {
    const fetchImpl = vi.fn(async () => {
      const abort = new Error("aborted");
      abort.name = "AbortError";
      throw abort;
    });
    await expect(requestAiPlayerDecision(
      {
        observation: {
          ...OBSERVATION,
          frame: { dataUrl: "data:image/jpeg;base64,AAAA", width: 960, height: 540 },
        } as unknown as typeof OBSERVATION,
        model: "qwen/qwen3.8-27b",
      },
      "user-timeout-2",
      { fetchImpl: fetchImpl as unknown as typeof fetch, config: CONFIG, timeoutMs: 1_000 },
    )).rejects.toMatchObject({ code: "upstream_timeout" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("reports an empty reply instead of returning a blank plan", async () => {
    const fetchImpl = vi.fn(async () => fakeResponse({ choices: [{ message: { content: "  " } }] }));
    await expect(requestAiPlayerDecision(
      { observation: OBSERVATION },
      "user-1",
      { fetchImpl: fetchImpl as unknown as typeof fetch, config: CONFIG },
    )).rejects.toMatchObject({ code: "invalid_response" });
  });

  it("enforces the daily cap before spending a request", async () => {
    aiPlayerInternals.clearUsage();
    const fetchImpl = vi.fn(async () => fakeResponse({ choices: [{ message: { content: "{}" } }] }));
    const config: AiPlayerConfig = {
      providers: [{ ...NUMES }, { ...OPENAI, apiKey: "" }],
      dailyRequestCap: 1,
    };
    await expect(requestAiPlayerDecision(
      { observation: OBSERVATION },
      "user-2",
      { fetchImpl: fetchImpl as unknown as typeof fetch, config },
    )).resolves.toBeTruthy();
    await expect(requestAiPlayerDecision(
      { observation: OBSERVATION },
      "user-2",
      { fetchImpl: fetchImpl as unknown as typeof fetch, config },
    )).rejects.toMatchObject({ code: "rate_limited" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    aiPlayerInternals.clearUsage();
  });

  afterEach(() => {
    aiPlayerInternals.clearUsage();
  });
});

describe("vision frames", () => {
  const FRAME = {
    dataUrl: "data:image/jpeg;base64,AAAA",
    width: 960,
    height: 540,
  };

  it("accepts a JPEG data URL and rejects anything else", () => {
    expect(sanitizeFrame(FRAME)).toEqual(FRAME);
    // An arbitrary URL would make the server fetch a third-party resource with
    // the operator's key attached to the request chain; SVG can carry script.
    expect(sanitizeFrame({ ...FRAME, dataUrl: "https://evil.example/x.png" })).toBeUndefined();
    expect(sanitizeFrame({ ...FRAME, dataUrl: "data:image/svg+xml;base64,AAAA" })).toBeUndefined();
    expect(sanitizeFrame(null)).toBeUndefined();
    expect(sanitizeFrame({ dataUrl: FRAME.dataUrl, width: 0, height: 0 })).toBeUndefined();
  });

  it("refuses an oversized frame instead of truncating it", () => {
    const huge = `data:image/jpeg;base64,${"A".repeat(3_000_000)}`;
    expect(() => sanitizeFrame({ ...FRAME, dataUrl: huge })).toThrow(AiPlayerError);
  });

  it("attaches the image only when the model can read it", () => {
    const withVision = buildRequestForMode("auto", "z-ai/glm-5.3", { ...OBSERVATION, frame: FRAME }, true);
    const userMessage = withVision.messages[1].content as unknown as Array<{ type: string }>;
    expect(Array.isArray(userMessage)).toBe(true);
    expect(userMessage.some((part) => part.type === "image_url")).toBe(true);

    const withoutVision = buildRequestForMode("auto", "deepseek/deepseek-v4.1-flash", { ...OBSERVATION, frame: FRAME }, false);
    // Text-only models get a string; sending parts would be a 400 from most
    // providers, and the tokens would be billed for nothing.
    expect(typeof withoutVision.messages[1].content).toBe("string");
  });

  it("reports vision support in the status payload", () => {
    // The regression behind the endless HTTP 400: z-ai/glm-5.3 is text-only in
    // the Numes catalogue, so attaching a frame to it is a rejected request.
    expect(modelSupportsVision("z-ai/glm-5.3")).toBe(false);
    // OpenAI's current chat models all read images, even unpinned ones.
    expect(modelSupportsVision("gpt-5.4-mini")).toBe(true);
    expect(modelSupportsVision("gpt-6.2-sol")).toBe(true);
    expect(modelSupportsVision("gpt-4.1-mini")).toBe(true);
    expect(modelSupportsVision("o4-mini")).toBe(true);
    expect(modelSupportsVision("gpt-3.5-turbo")).toBe(false);
    expect(modelSupportsVision("deepseek/deepseek-v4.1-flash")).toBe(false);
    expect(modelSupportsVision("qwen/qwen3.8-27b")).toBe(true);
    expect(modelSupportsVision("uniboshi/kimi-k3-abliterated-v1")).toBe(true);
    // The default model is text-only, so the status must say so.
    expect(describeAiPlayerStatus(CONFIG).vision).toBe(false);
    expect(describeAiPlayerStatus({
      providers: [{ ...NUMES, model: "qwen/qwen3.8-27b" }, { ...OPENAI, apiKey: "" }],
      dailyRequestCap: 0,
    }).vision).toBe(true);
  });

  it("tells the model what it just did and that it is repeating", () => {
    const text = buildObservationText({
      ...OBSERVATION,
      lastActions: ["a"],
      repeatCount: 4,
      frame: FRAME,
    });
    expect(text).toContain("前回の操作: a");
    expect(text).toContain("同じ操作を 4 回");
    expect(text).toContain("画面画像を添付");
  });
});

describe("chat mode", () => {
  it("uses the chat prompt and carries the instruction", () => {
    const request = buildRequestForMode(
      "chat",
      "z-ai/glm-5.3",
      { ...OBSERVATION, instruction: "左の扉を開けて" },
      true,
    );
    expect(request.messages[0].content).toContain("会話");
    const text = request.messages[1].content as unknown as Array<{ type: string; text?: string }>;
    const joined = Array.isArray(text) ? text.map((part) => part.text ?? "").join(" ") : String(text);
    expect(joined).toContain("左の扉を開けて");
  });

  it("rejects an empty chat message before spending a request", async () => {
    const fetchImpl = vi.fn();
    await expect(requestAiPlayerChat(
      { observation: OBSERVATION, message: "   " },
      "user-1",
      { fetchImpl: fetchImpl as unknown as typeof fetch, config: CONFIG },
    )).rejects.toMatchObject({ code: "invalid_response", statusCode: 400 });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("routes a chat turn through the same transport", async () => {
    const fetchImpl = vi.fn(async () => fakeResponse({
      choices: [{ message: { content: '{"reply":"了解しました","actions":[]}' } }],
    }));
    const result = await requestAiPlayerChat(
      { observation: OBSERVATION, message: "こんにちは", includeFrame: false },
      "user-1",
      { fetchImpl: fetchImpl as unknown as typeof fetch, config: CONFIG },
    );
    expect(result.raw).toContain("了解しました");
    const [, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(String(init.body)).toContain("こんにちは");
  });
});


describe("all-provider support", () => {
  it("resolves every provider from its env key, with transport and defaults", () => {
    const config = resolveAiPlayerConfig({
      JARVISAI_API_KEY: "k1",
      OPENMINDS_API_KEY: "k2",
      VSLLM_API_KEY: "k3",
      STEYG_API_KEY: "k4",
      GEMINI_API_KEY: "k5",
    } as NodeJS.ProcessEnv);
    const byId = new Map(config.providers.map((p) => [p.id, p]));
    expect(byId.get("jarvisai")).toMatchObject({
      baseUrl: "https://jarvisai.to/v1", model: "gpt-6.1-sol", transport: "responses",
    });
    expect(byId.get("openminds")).toMatchObject({
      baseUrl: "https://openminds.one/v1", model: "gpt-6.1-sol", transport: "responses",
    });
    expect(byId.get("vsllm")).toMatchObject({
      baseUrl: "https://vsllm.cc/v1", model: "gpt-6.3-astra", transport: "chat",
    });
    expect(byId.get("steyg")).toMatchObject({
      baseUrl: "https://steyg.one/v1", model: "gpt-6.3-astra", transport: "responses",
    });
    expect(byId.get("gemini")).toMatchObject({
      baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
      model: "gemini-2.5-flash-lite", transport: "chat",
    });
    const status = describeAiPlayerStatus(config);
    expect(status.providers.filter((p) => p.configured).map((p) => p.provider))
      .toEqual(["jarvisai", "openminds", "vsllm", "steyg", "gemini"]);
    expect(status.models.some((m) => m.provider === "gemini" && m.vision)).toBe(true);
    expect(status.models.some((m) => m.provider === "jarvisai" && m.id === "gpt-6.3-astra")).toBe(true);
  });

  it("rejects slash model ids for bare-id providers", () => {
    const config = resolveAiPlayerConfig({ GEMINI_API_KEY: "k" } as NodeJS.ProcessEnv);
    const gemini = config.providers.find((p) => p.id === "gemini")!;
    expect(resolveRequestModel("gemini-2.5-flash", gemini)).toBe("gemini-2.5-flash");
    expect(() => resolveRequestModel("google/gemini-2.5-flash", gemini)).toThrow(AiPlayerError);
    expect(modelSupportsVision("gemini-2.5-flash-lite")).toBe(true);
  });

  it("builds a Responses request with instructions, input_image and streaming", async () => {
    const { buildResponsesRequestForMode } = await import("./aiPlayer");
    const body = buildResponsesRequestForMode("auto", "gpt-6.1-sol", {
      ...OBSERVATION,
      frame: { dataUrl: "data:image/jpeg;base64,AAAA", width: 768, height: 432 },
    }, true);
    expect(body.stream).toBe(true);
    expect(body.instructions.length).toBeGreaterThan(0);
    expect(body.input[0].content).toContainEqual(
      { type: "input_image", image_url: "data:image/jpeg;base64,AAAA" },
    );
    const textOnly = buildResponsesRequestForMode("auto", "gpt-6.1-sol", OBSERVATION, false);
    expect(textOnly.input[0].content).toHaveLength(1);
  });

  it("parses streamed Responses SSE and plain JSON", async () => {
    const { extractResponsesText } = await import("./aiPlayer");
    const sse = [
      'data: {"type":"response.output_text.delta","delta":"{\\"plan\\":\\"go\\"}"}',
      'data: {"type":"response.completed","response":{"output_text":"{\\"plan\\":\\"go\\",\\"actions\\":[]}","usage":{"input_tokens":10,"output_tokens":5}}}',
      "data: [DONE]",
    ].join("\n");
    const parsed = extractResponsesText(sse);
    expect(parsed.text).toContain('"plan":"go"');
    expect(parsed.usage).toEqual({ inputTokens: 10, outputTokens: 5 });
    const json = extractResponsesText(JSON.stringify({
      output: [{ content: [{ type: "output_text", text: "hello" }] }],
    }));
    expect(json.text).toBe("hello");
  });

  it("runs a round through a Responses relay and drops a refused frame", async () => {
    const config = resolveAiPlayerConfig({ JARVISAI_API_KEY: "k" } as NodeJS.ProcessEnv);
    const urls: string[] = [];
    let calls = 0;
    const fetchImpl = (async (url: string) => {
      urls.push(String(url));
      calls += 1;
      if (calls === 1) {
        return {
          ok: false, status: 400, headers: new Headers(),
          text: async () => '{"error":{"message":"image not supported"}}',
          json: async () => ({ error: { message: "image not supported" } }),
        } as unknown as Response;
      }
      return {
        ok: true, status: 200, headers: new Headers(),
        text: async () => 'data: {"type":"response.output_text.delta","delta":"{\\"plan\\":\\"ok\\",\\"actions\\":[]}"}\n',
        json: async () => ({}),
      } as unknown as Response;
    }) as unknown as typeof fetch;
    const result = await requestAiPlayerDecision(
      {
        provider: "jarvisai",
        observation: {
          ...OBSERVATION,
          frame: { dataUrl: "data:image/jpeg;base64,AAAA", width: 768, height: 432 },
        },
      },
      "user-1",
      { config, fetchImpl },
    );
    expect(urls).toEqual(["https://jarvisai.to/v1/responses", "https://jarvisai.to/v1/responses"]);
    expect(result.droppedFrame).toBe(true);
    expect(result.raw).toContain('"plan":"ok"');
  });
});
