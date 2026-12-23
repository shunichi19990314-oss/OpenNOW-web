import express from "express";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";

import { registerApi, speedTestInternals } from "./api";

/**
 * `/api/speedtest/stream-token`: hands the diagnostics page the external
 * saturation Worker's URL plus a 60-second token, or 404 when no Worker is
 * configured (the page then uses the same-origin fallback stream).
 */

let server: Server | null = null;
let baseUrl = "";
const savedEnv = { ...process.env };

async function start(): Promise<void> {
  const app = express();
  registerApi(app);
  server = createServer(app);
  await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${address.port}`;
}

afterEach(async () => {
  process.env = { ...savedEnv };
  speedTestInternals.resetStreamTokenCalls();
  if (server) {
    await new Promise<void>((resolve) => server?.close(() => resolve()));
    server = null;
  }
});

describe("stream token endpoint", () => {
  it("answers 404 when no Worker is configured", async () => {
    delete process.env.SPEEDTEST_WORKER_URL;
    delete process.env.SPEEDTEST_WORKER_SECRET;
    await start();
    const response = await fetch(`${baseUrl}/api/speedtest/stream-token`);
    expect(response.status).toBe(404);
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("issues a token the Worker accepts", async () => {
    process.env.SPEEDTEST_WORKER_URL = "https://worker.example.com/";
    process.env.SPEEDTEST_WORKER_SECRET = "test-secret-for-token-tests";
    await start();
    const response = await fetch(`${baseUrl}/api/speedtest/stream-token`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { url: string; token: string; expiresAt: number };
    expect(body.url).toBe("https://worker.example.com/");
    expect(body.expiresAt).toBeGreaterThan(Math.floor(Date.now() / 1000));
    expect(body.expiresAt).toBeLessThanOrEqual(
      Math.floor(Date.now() / 1000) + speedTestInternals.STREAM_TOKEN_TTL_SEC,
    );
    // Cross-check against the Worker's own verifier, not a copy of it.
    // @ts-ignore - plain JS module without type declarations
    const worker = await import("../../workers/speedtest-stream/worker.js");
    expect(await worker.verifyToken(body.token, "test-secret-for-token-tests")).toBe(true);
    expect(await worker.verifyToken(body.token, "wrong-secret")).toBe(false);
  });

  it("rate limits token issuance per client", async () => {
    process.env.SPEEDTEST_WORKER_URL = "https://worker.example.com/";
    process.env.SPEEDTEST_WORKER_SECRET = "test-secret-for-token-tests";
    await start();
    for (let i = 0; i < 5; i += 1) {
      const ok = await fetch(`${baseUrl}/api/speedtest/stream-token`);
      expect(ok.status).toBe(200);
      await ok.text();
    }
    const refused = await fetch(`${baseUrl}/api/speedtest/stream-token`);
    expect(refused.status).toBe(429);
    expect(refused.headers.get("retry-after")).toMatch(/^\d+$/);
  });
});
