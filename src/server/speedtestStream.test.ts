import express from "express";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";

import { apiErrorHandler } from "./httpErrorHandler";
import { registerApi, speedTestInternals } from "./api";

/**
 * `/api/speedtest/stream` refusals.
 *
 * The route is the one place in the app that writes a body *and* can decide to
 * refuse midway. Every refusal therefore has to pick one of two shapes:
 *
 *  - before the first byte — a real status code (`429` + `Retry-After`);
 *  - after the first byte — no header writes at all, just `end()`.
 *
 * Getting the second case wrong is invisible to a status-code assertion: the
 * `setHeader` throws ERR_HTTP_HEADERS_SENT, the error handler runs, and because
 * the headers were already on the wire *its* `response.status()` throws too, so
 * Express destroys the socket. The client then sees `200`, a truncated body and
 * `TypeError: terminated`. That is what these tests pin down.
 */

let server: Server | null = null;
let baseUrl = "";

function buildApp(): express.Express {
  const app = express();
  registerApi(app);
  // The production handler, not a stand-in: the failure mode lives in it.
  app.use(apiErrorHandler);
  return app;
}

async function start(): Promise<void> {
  const app = buildApp();
  server = createServer(app);
  await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${address.port}`;
}

afterEach(async () => {
  speedTestInternals.resetStreamBudgets();
  if (server) {
    await new Promise<void>((resolve) => server?.close(() => resolve()));
    server = null;
  }
});

describe("diagnostics stream refusals", () => {
  it("answers with a clean 429 before any byte when the budget is already spent", async () => {
    speedTestInternals.resetStreamBudgets();
    // Drain the anonymous bucket, the key an unauthenticated probe gets.
    expect(
      speedTestInternals.claimStreamBytes(
        "anonymous",
        speedTestInternals.STREAM_BUDGET_PER_CLIENT_BURST_BYTES,
      ),
    ).toBeNull();

    await start();
    const response = await fetch(`${baseUrl}/api/speedtest/stream`);

    // A real refusal: the status and the Retry-After hint both survive.
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toMatch(/^\d+$/);
    const body = (await response.json()) as { error?: string };
    expect(body.error).toBeTruthy();
  });

  it("stops mid-stream without touching headers once the budget runs out", async () => {
    speedTestInternals.resetStreamBudgets();
    // Leave exactly one accounting step: the pre-flight claim is affordable,
    // and the bucket refills (8 MiB/s) slower than the stream writes
    // (12.5 MiB/s), so an in-loop step is refused within a few hundred ms.
    expect(
      speedTestInternals.claimStreamBytes(
        "anonymous",
        speedTestInternals.STREAM_BUDGET_PER_CLIENT_BURST_BYTES
          - speedTestInternals.STREAM_BUDGET_ACCOUNTING_STEP_BYTES,
      ),
    ).toBeNull();

    await start();
    const response = await fetch(`${baseUrl}/api/speedtest/stream`);

    // The body simply ends — no ERR_HTTP_HEADERS_SENT, no destroyed socket.
    // `arrayBuffer()` would reject with `TypeError: terminated` if the server
    // had thrown after the first chunk.
    expect(response.status).toBe(200);
    const bytes = (await response.arrayBuffer()).byteLength;
    expect(bytes).toBeGreaterThan(0);
    // Cut off well before the per-response cap, i.e. the budget did the work.
    expect(bytes).toBeLessThan(speedTestInternals.SPEED_TEST_STREAM_MAX_BYTES);
  });
});
