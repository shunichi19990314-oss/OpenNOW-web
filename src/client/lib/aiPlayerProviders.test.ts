import { describe, expect, it } from "vitest";

import type { AiPlayerStatus } from "../../shared/aiPlayer";
import { modelForProvider, modelOptionsFrom, providersOf } from "./aiPlayerProviders";

const OPENAI_ONLY: AiPlayerStatus = {
  configured: true,
  provider: "openai",
  model: "gpt-5.4-mini",
  baseUrl: "https://api.openai.com/v1",
  vision: true,
  providers: [
    { provider: "numes", configured: false, model: "z-ai/glm-5.3", vision: false },
    { provider: "openai", configured: true, model: "gpt-5.4-mini", vision: true },
  ],
  models: [
    { provider: "openai", id: "gpt-5.4-mini", vision: true },
    { provider: "openai", id: "gpt-6.2-sol", vision: true },
  ],
};

const BOTH: AiPlayerStatus = {
  configured: true,
  provider: "numes",
  model: "z-ai/glm-5.3",
  baseUrl: "https://api.numes.ai/api/v1",
  vision: false,
  providers: [
    { provider: "numes", configured: true, model: "z-ai/glm-5.3", vision: false },
    { provider: "openai", configured: true, model: "gpt-5.4-mini", vision: true },
  ],
  models: [
    { provider: "numes", id: "z-ai/glm-5.3", vision: false },
    { provider: "numes", id: "qwen/qwen3.8-27b", vision: true },
    { provider: "openai", id: "gpt-5.4-mini", vision: true },
  ],
};

describe("AI player provider picker", () => {
  it("offers only the provider that has a key", () => {
    expect(providersOf(OPENAI_ONLY)).toEqual([{ provider: "openai", model: "gpt-5.4-mini" }]);
    expect(providersOf(BOTH).map((entry) => entry.provider)).toEqual(["numes", "openai"]);
  });

  it("lists GPT models for an OpenAI-only server and nothing else", () => {
    const options = modelOptionsFrom(OPENAI_ONLY);
    expect(options.map((option) => option.id)).toEqual(["gpt-5.4-mini", "gpt-6.2-sol"]);
    expect(options.every((option) => option.provider === "openai")).toBe(true);
  });

  it("switches to the provider's own default model", () => {
    // A Numes id sent to OpenAI would be rejected, so switching must not carry it over.
    expect(modelForProvider("openai", BOTH, modelOptionsFrom(BOTH))).toBe("gpt-5.4-mini");
    expect(modelForProvider("numes", BOTH, modelOptionsFrom(BOTH))).toBe("z-ai/glm-5.3");
  });

  it("falls back to the hard-coded list for a server without provider data", () => {
    const legacy = {
      configured: true,
      provider: "numes",
      model: "z-ai/glm-5.3",
      baseUrl: "https://api.numes.ai/api/v1",
      vision: false,
    } as AiPlayerStatus;
    const options = modelOptionsFrom(legacy);
    expect(options[0]).toEqual({ provider: "numes", id: "z-ai/glm-5.3", vision: false });
    expect(options.length).toBeGreaterThan(1);
    expect(providersOf(legacy)).toEqual([{ provider: "numes", model: "z-ai/glm-5.3" }]);
  });

  it("is empty before the status arrives", () => {
    expect(modelOptionsFrom(null)).toEqual([]);
    expect(providersOf(null)).toEqual([]);
    expect(modelForProvider("openai", null, [])).toBe("");
  });
});
