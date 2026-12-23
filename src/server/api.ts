import { createHmac, randomBytes } from "node:crypto";

import type { Express, NextFunction, Request, Response } from "express";

import type { CatalogBrowseRequest, SessionAdReportRequest, SessionClaimRequest, SessionCreateRequest, SessionPollRequest, SessionStopRequest } from "@shared/gfn";
import { browseCatalogUncached, fetchFeaturedGames } from "./gfn/catalogBrowse";
import { resolveLaunchAppId, resolveStoreUrl } from "./gfn/gameAppMapper";
import { fetchLibraryGamesUncached, markGameOwned } from "./gfn/libraryGames";
import { fetchPublicGamesUncached } from "./gfn/publicGames";
import { claimSession, createSession, getActiveSessions, pollSession, reportSessionAd, stopSession } from "./gfn/cloudmatch";
import { isTrustedCloudMatchBase, normalizeCloudMatchBaseUrl } from "./gfn/cloudmatchTransport";
import { fetchSubscription } from "./gfn/subscription";
import { getLoginProviders } from "./webAuth";
import { getExistingSession, getSession } from "./sessionStore";
import {
  AiPlayerError,
  describeAiPlayerStatus,
  requestAiPlayerChat,
  requestAiPlayerDecision,
} from "./aiPlayer";
import { SPEED_TEST_STREAM } from "@shared/speedTestStream";

function asyncRoute(handler: (request: Request, response: Response) => Promise<void>) {
  return (request: Request, response: Response, next: NextFunction) => {
    void handler(request, response).catch(next);
  };
}

const SPEED_TEST_MIN_BYTES = 256 * 1024;
const SPEED_TEST_MAX_BYTES = 24 * 1024 * 1024;
const SPEED_TEST_DEFAULT_BYTES = 8 * 1024 * 1024;
const SPEED_TEST_CHUNK_BYTES = 64 * 1024;
/**
 * Hard cap on one `/api/speedtest/stream` response.
 *
 * The diagnostics page aborts the stream after a few seconds, so this is only
 * reached by a client that ignores its own timer. 128 MiB bounds one call to
 * about a second on a gigabit link and is unreachable in normal use.
 */
const SPEED_TEST_STREAM_MAX_BYTES = SPEED_TEST_STREAM.maxResponseBytes;

/**
 * Per-session cap on the throughput probe.
 *
 * `/api/speedtest` is a metered-egress endpoint: 24 MiB per call is fine once
 * per launch, but a stuck retry loop (or a signed-in visitor on the free plan)
 * would bill the operator for the same download in a tight loop. The pre-launch
 * connection test only runs a handful of probes, so a short cooldown is
 * invisible in normal use while bounding worst-case egress.
 */
const SPEED_TEST_MIN_INTERVAL_MS = 5_000;
const speedTestLastCallBySession = new Map<string, number>();
const SPEED_TEST_TRACKED_SESSIONS_LIMIT = 256;

function claimSpeedTestSlot(sessionKey: string, nowMs: number = Date.now()): number | null {
  // A missing entry means "never measured", not "measured at epoch 0": the
  // latter would deny the very first request on a clock near zero.
  const lastCall = speedTestLastCallBySession.get(sessionKey);
  if (lastCall !== undefined) {
    const elapsed = nowMs - lastCall;
    if (elapsed < SPEED_TEST_MIN_INTERVAL_MS) {
      return Math.max(1, Math.ceil((SPEED_TEST_MIN_INTERVAL_MS - elapsed) / 1000));
    }
  }
  // Refresh insertion order so the oldest entry is evicted first (FIFO ring).
  speedTestLastCallBySession.delete(sessionKey);
  speedTestLastCallBySession.set(sessionKey, nowMs);
  while (speedTestLastCallBySession.size > SPEED_TEST_TRACKED_SESSIONS_LIMIT) {
    const oldest = speedTestLastCallBySession.keys().next();
    if (oldest.done) break;
    speedTestLastCallBySession.delete(oldest.value);
  }
  return null;
}

/**
 * Short-lived tokens for the external saturation-stream Worker.
 *
 * When `SPEEDTEST_WORKER_URL` and `SPEEDTEST_WORKER_SECRET` are set, the
 * Wi-Fi diagnostics page downloads its saturation bytes from that Worker
 * instead of this server, so a run costs this instance a few hundred bytes
 * instead of ~340 MB of metered egress. The token is
 * `base64url(payload).base64url(hmac-sha256(payload))` with payload
 * `{"exp":<unix seconds>,"nonce":"..."}`; the Worker in
 * `workers/speedtest-stream/` verifies it. Sixty seconds covers the 9 s
 * saturation window plus stream reopens, with margin for clock skew.
 *
 * Issuance is unauthenticated (the diagnostics page is), so it is rate
 * limited per client address: a token is only useful for pulling paced
 * dummy bytes from the Worker, but unlimited minting would still let a
 * script keep the Worker busy at the operator's request quota.
 */
const STREAM_TOKEN_TTL_SEC = 60;
const STREAM_TOKEN_WINDOW_MS = 10_000;
const STREAM_TOKEN_MAX_PER_WINDOW = 5;
const STREAM_TOKEN_TRACKED_CLIENTS_LIMIT = 512;
const streamTokenCallsByClient = new Map<string, number[]>();

function issueStreamToken(secret: string, nowMs: number = Date.now()): { token: string; expiresAt: number } {
  const expiresAt = Math.floor(nowMs / 1000) + STREAM_TOKEN_TTL_SEC;
  const payload = Buffer.from(
    JSON.stringify({ exp: expiresAt, nonce: randomBytes(9).toString("base64url") }),
  );
  const signature = createHmac("sha256", secret).update(payload).digest();
  return {
    token: `${payload.toString("base64url")}.${signature.toString("base64url")}`,
    expiresAt,
  };
}

/** Returns seconds to wait, or null when the call may proceed. */
function claimStreamTokenSlot(clientKey: string, nowMs: number = Date.now()): number | null {
  const cutoff = nowMs - STREAM_TOKEN_WINDOW_MS;
  const calls = (streamTokenCallsByClient.get(clientKey) ?? []).filter((at) => at > cutoff);
  if (calls.length >= STREAM_TOKEN_MAX_PER_WINDOW) {
    streamTokenCallsByClient.set(clientKey, calls);
    return Math.max(1, Math.ceil((calls[0] + STREAM_TOKEN_WINDOW_MS - nowMs) / 1000));
  }
  calls.push(nowMs);
  streamTokenCallsByClient.delete(clientKey);
  streamTokenCallsByClient.set(clientKey, calls);
  while (streamTokenCallsByClient.size > STREAM_TOKEN_TRACKED_CLIENTS_LIMIT) {
    const oldest = streamTokenCallsByClient.keys().next();
    if (oldest.done) break;
    streamTokenCallsByClient.delete(oldest.value);
  }
  return null;
}

function resolveStreamTokenClientKey(request: Request): string {
  const forwarded = request.header("x-forwarded-for");
  if (forwarded) {
    const first = forwarded.split(",")[0]?.trim();
    if (first) return first;
  }
  return request.socket.remoteAddress ?? "unknown";
}

/**
 * Guard rails for the unauthenticated diagnostics stream.
 *
 * `/api/speedtest/stream` has no auth requirement — that is what makes the
 * Wi-Fi diagnostics page usable without an account — and a GET handler is not
 * covered by the client-marker guard. A per-response byte cap alone is
 * therefore not enough: a caller could repeat the request and drain metered
 * egress for as long as it liked.
 *
 * Three limits, each answering a different misuse:
 *
 *  - **pacing** — every response is paced to `STREAM_PACED_BYTES_PER_SEC`, so
 *    holding a connection open cannot pull a gigabit. A run of three streams
 *    offers ~300 Mbps, which is enough to fill a fast home link (the point of
 *    the measurement) without letting one request exhaust the line;
 *  - **concurrency** — one client may hold at most `STREAM_MAX_CONCURRENT`
 *    streams, which bounds instantaneous egress to pacing × concurrency;
 *  - **budget** — a per-client byte bucket (refilling, so normal use is never
 *    locked out) and a much larger per-instance daily allowance.
 *
 * The accounting is per MiB *as bytes are written*, not per request: the page
 * opens three streams at once and aborts them after a few seconds, and a
 * per-request claim would have the second stream rejected on the spot.
 */
const STREAM_PACED_BYTES_PER_SEC = SPEED_TEST_STREAM.pacedBytesPerSecond;
const STREAM_MAX_CONCURRENT = SPEED_TEST_STREAM.maxConcurrent;
const STREAM_BUDGET_PER_CLIENT_BYTES_PER_SEC = 8 * 1024 * 1024;
/**
 * One full diagnostics run costs 3 streams × 12.5 MB/s × 9 s ≈ 340 MB.
 *
 * This same-origin stream is the fallback path: when a speedtest Worker is
 * configured (see `/api/speedtest/stream-token`) the saturation bytes come
 * from there and this budget is barely touched. The caps are sized for
 * metered free hosting (a 5 GB/month egress quota): a 700 MiB burst covers
 * two back-to-back fallback runs, and 1 GiB/day for the whole instance
 * leaves room for the app itself. The previous 20 GiB/day could exhaust a
 * month's quota in hours. The budget is in-memory, so a restart refills it;
 * it bounds continuous abuse, not a determined caller across restarts.
 */
const STREAM_BUDGET_PER_CLIENT_BURST_BYTES = 700 * 1024 * 1024;
const STREAM_BUDGET_INSTANCE_BYTES_PER_DAY = 1024 * 1024 * 1024;
const STREAM_BUDGET_CLIENTS_LIMIT = 512;
/** Bytes charged per accounting step; small enough that an abort is cheap. */
const STREAM_BUDGET_ACCOUNTING_STEP_BYTES = 1024 * 1024;

interface TokenBucket {
  tokens: number;
  updatedAtMs: number;
}

const streamBucketsByClient = new Map<string, TokenBucket>();
const streamActiveByClient = new Map<string, number>();
const instanceBucket: TokenBucket = {
  tokens: STREAM_BUDGET_INSTANCE_BYTES_PER_DAY,
  updatedAtMs: 0,
};

function refill(bucket: TokenBucket, ratePerSecond: number, burst: number, nowMs: number): void {
  // The first use seeds `updatedAtMs`; without this the elapsed time since the
  // epoch would refill the bucket instantly and the budget would never bite.
  if (bucket.updatedAtMs === 0) {
    bucket.updatedAtMs = nowMs;
    bucket.tokens = burst;
    return;
  }
  const elapsedSeconds = Math.max(0, nowMs - bucket.updatedAtMs) / 1000;
  bucket.updatedAtMs = nowMs;
  bucket.tokens = Math.min(burst, bucket.tokens + elapsedSeconds * ratePerSecond);
}

function clientBucket(clientKey: string, nowMs: number): TokenBucket {
  let bucket = streamBucketsByClient.get(clientKey);
  if (!bucket) {
    bucket = { tokens: STREAM_BUDGET_PER_CLIENT_BURST_BYTES, updatedAtMs: nowMs };
    streamBucketsByClient.set(clientKey, bucket);
    while (streamBucketsByClient.size > STREAM_BUDGET_CLIENTS_LIMIT) {
      const oldest = streamBucketsByClient.keys().next();
      if (oldest.done) break;
      streamBucketsByClient.delete(oldest.value);
    }
  }
  // Refresh insertion order for the FIFO eviction above.
  streamBucketsByClient.delete(clientKey);
  streamBucketsByClient.set(clientKey, bucket);
  refill(bucket, STREAM_BUDGET_PER_CLIENT_BYTES_PER_SEC, STREAM_BUDGET_PER_CLIENT_BURST_BYTES, nowMs);
  return bucket;
}

/**
 * Spend `bytes` from both byte budgets, or report how long to wait.
 *
 * Called once per accounting step while a response is streaming, so the charge
 * tracks bytes that actually left the server (an aborted probe costs what it
 * used, not the cap).
 */
function claimStreamBytes(clientKey: string, bytes: number, nowMs: number = Date.now()): number | null {
  refill(instanceBucket, STREAM_BUDGET_INSTANCE_BYTES_PER_DAY / 86_400, STREAM_BUDGET_INSTANCE_BYTES_PER_DAY, nowMs);
  const bucket = clientBucket(clientKey, nowMs);

  if (bucket.tokens < bytes || instanceBucket.tokens < bytes) {
    const available = Math.min(bucket.tokens, instanceBucket.tokens);
    const rate = bucket.tokens < bytes
      ? STREAM_BUDGET_PER_CLIENT_BYTES_PER_SEC
      : STREAM_BUDGET_INSTANCE_BYTES_PER_DAY / 86_400;
    return Math.max(1, Math.ceil((bytes - available) / rate));
  }

  bucket.tokens -= bytes;
  instanceBucket.tokens -= bytes;
  return null;
}

/**
 * Reserve one of the client's concurrent stream slots.
 *
 * Returns null on success, or the seconds to wait when the client already holds
 * the maximum. The caller must release the slot in a `finally`.
 */
function acquireStreamSlot(clientKey: string): number | null {
  const active = streamActiveByClient.get(clientKey) ?? 0;
  if (active >= STREAM_MAX_CONCURRENT) return 5;
  streamActiveByClient.set(clientKey, active + 1);
  return null;
}

function releaseStreamSlot(clientKey: string): void {
  const active = streamActiveByClient.get(clientKey) ?? 0;
  if (active <= 1) {
    streamActiveByClient.delete(clientKey);
    return;
  }
  streamActiveByClient.set(clientKey, active - 1);
}

/**
 * Wait until the socket drains, or until it closes.
 *
 * A one-shot listener per back-pressure event leaks listeners: a slow client
 * can hit thousands of these on a single response, which is what produced
 * `MaxListenersExceededWarning: 11 close listeners added to [ServerResponse]`.
 * Both listeners are removed by whichever one fires.
 */
function waitForDrain(response: Response): Promise<void> {
  return new Promise<void>((resolve) => {
    const done = (): void => {
      response.off("drain", done);
      response.off("close", done);
      resolve();
    };
    response.once("drain", done);
    response.once("close", done);
  });
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export const speedTestInternals = {
  claimSpeedTestSlot,
  claimStreamTokenSlot,
  issueStreamToken,
  STREAM_TOKEN_TTL_SEC,
  resetStreamTokenCalls(): void {
    streamTokenCallsByClient.clear();
  },
  claimStreamBytes,
  acquireStreamSlot,
  releaseStreamSlot,
  SPEED_TEST_MIN_INTERVAL_MS,
  /** Exposed so the guard-rail test can assert the cap without parsing source. */
  SPEED_TEST_STREAM_MAX_BYTES,
  STREAM_PACED_BYTES_PER_SEC,
  STREAM_MAX_CONCURRENT,
  STREAM_BUDGET_PER_CLIENT_BURST_BYTES,
  STREAM_BUDGET_ACCOUNTING_STEP_BYTES,
  resetStreamBudgets(): void {
    streamBucketsByClient.clear();
    streamActiveByClient.clear();
    instanceBucket.tokens = STREAM_BUDGET_INSTANCE_BYTES_PER_DAY;
    instanceBucket.updatedAtMs = 0;
  },
};

function resolveSpeedTestByteCount(raw: unknown): number {
  const parsed = Number.parseInt(typeof raw === "string" ? raw : "", 10);
  if (!Number.isFinite(parsed)) {
    return SPEED_TEST_DEFAULT_BYTES;
  }
  return Math.min(SPEED_TEST_MAX_BYTES, Math.max(SPEED_TEST_MIN_BYTES, parsed));
}

export function registerApi(app: Express): void {
  app.get("/api/health", (_request, response) => {
    response.json({
      ok: true,
      runtime: "web",
      streamer: "webrtc",
      // Render and Railway both inject the deployed git metadata; exposing it
      // here lets anyone verify from the outside which commit is live.
      commit: process.env.RENDER_GIT_COMMIT ?? process.env.RAILWAY_GIT_COMMIT_SHA ?? null,
      branch: process.env.RENDER_GIT_BRANCH ?? process.env.RAILWAY_GIT_BRANCH ?? null,
      uptimeSec: Math.round(process.uptime()),
    });
  });

  /**
   * Download throughput probe used by the pre-launch connection test. Sends a
   * fixed-size incompressible body so the browser measures real transfer rate
   * rather than compression speed. Signed-in visitors only: the response is
   * metered egress, and an open endpoint would be an amplification target.
   */
  app.get("/api/speedtest", asyncRoute(async (request, response) => {
    const session = getSession(request, response);
    await session.requireAuth();

    // Cooldown keyed by the session, so one visitor cannot exhaust the
    // instance's egress while other visitors keep their measurements.
    const retryAfterSec = claimSpeedTestSlot(session.accountingKey());
    if (retryAfterSec !== null) {
      response.setHeader("Retry-After", String(retryAfterSec));
      response.setHeader("Cache-Control", "no-store");
      response.status(429).json({ error: "スピードテストの回数が多すぎます。数秒後にもう一度お試しください。" });
      return;
    }

    const total = resolveSpeedTestByteCount(request.query.bytes);
    // Repeating a fixed 64 KiB pattern keeps allocations flat while defeating
    // transfer-encoding compression.
    const chunk = Buffer.allocUnsafe(SPEED_TEST_CHUNK_BYTES);
    for (let offset = 0; offset < chunk.length; offset += 1) {
      chunk[offset] = 0x20 + ((offset * 31 + 7) % 95);
    }

    response.setHeader("Content-Type", "application/octet-stream");
    response.setHeader("Content-Length", String(total));
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("X-Robots-Tag", "noindex");

    let remaining = total;
    while (remaining > 0 && !response.writableEnded && !response.destroyed) {
      const slice = remaining >= chunk.length ? chunk : chunk.subarray(0, remaining);
      remaining -= slice.length;
      if (!response.write(slice)) {
        await waitForDrain(response);
      }
    }
    if (request.aborted || response.destroyed) {
      return;
    }
    response.end();
  }));

  /**
   * Token for the external saturation-stream Worker, when one is configured.
   *
   * The diagnostics page asks here first; a 404 means "no Worker configured"
   * and the page falls back to the same-origin stream below. The Worker URL
   * is only ever handed out by this endpoint, never baked into the bundle.
   */
  app.get("/api/speedtest/stream-token", (request, response) => {
    response.setHeader("Cache-Control", "no-store");
    const url = process.env.SPEEDTEST_WORKER_URL;
    const secret = process.env.SPEEDTEST_WORKER_SECRET;
    if (!url || !secret) {
      response.status(404).json({ error: "speedtest worker not configured" });
      return;
    }
    const retryAfterSec = claimStreamTokenSlot(resolveStreamTokenClientKey(request));
    if (retryAfterSec !== null) {
      response.setHeader("Retry-After", String(retryAfterSec));
      response.status(429).json({ error: "トークンの発行回数が多すぎます。少し待ってからもう一度お試しください。" });
      return;
    }
    const { token, expiresAt } = issueStreamToken(secret);
    response.json({ url, token, expiresAt });
  });

  /**
   * Paced, bounded stream used by the Wi-Fi diagnostics page to keep the link
   * busy while it measures latency under load.
   *
   * Deliberately separate from `/api/speedtest`: that endpoint answers "how
   * fast is the link" and is both auth-gated and rate-limited per session,
   * because it moves metered egress. The diagnostics page needs the opposite
   * shape — it holds the queue full *on purpose*, opens a few streams in
   * parallel, and aborts them once the probes are done — so sharing the metered
   * endpoint would trip its cooldown on every run.
   *
   * Guard rails (see the budget block above):
   *   - paced writes, so one connection cannot pull a gigabit;
   *   - a concurrent-stream cap per client;
   *   - a byte budget charged per MiB written, so an aborted probe costs only
   *     what it used and a repeat loop settles at the refill rate;
   *   - a hard per-response cap, and a stop on abort.
   */
  app.get("/api/speedtest/stream", asyncRoute(async (request, response) => {
    const clientKey = getExistingSession(request)?.accountingKey() ?? "anonymous";
    const slotRetry = acquireStreamSlot(clientKey);
    if (slotRetry !== null) {
      response.setHeader("Retry-After", String(slotRetry));
      response.setHeader("Cache-Control", "no-store");
      response.status(429).json({
        error: "Wi-Fi 診断の同時接続が多すぎます。少し待ってからもう一度お試しください。",
      });
      return;
    }

    try {
      // Spend the first accounting step *before* the first byte leaves.
      //
      // This is the only point at which an exhausted budget can still be
      // reported as an HTTP status: once `response.write()` runs, the headers
      // are on the wire and `setHeader()`/`status()` throw
      // ERR_HTTP_HEADERS_SENT, which the error handler cannot turn into a JSON
      // body either — the socket is destroyed and the caller sees a truncated
      // `200` with no `Retry-After` to wait on. Claiming one step up front
      // costs an aborted probe 1 MiB (the same granularity the mid-stream
      // accounting already uses) and gives an over-budget client a clean 429.
      const preflightRetrySec = claimStreamBytes(clientKey, STREAM_BUDGET_ACCOUNTING_STEP_BYTES);
      if (preflightRetrySec !== null) {
        response.setHeader("Retry-After", String(preflightRetrySec));
        response.setHeader("Cache-Control", "no-store");
        response.status(429).json({
          error: "Wi-Fi 診断の通信量が上限に達しました。少し待ってからもう一度お試しください。",
        });
        return;
      }

      const chunk = Buffer.allocUnsafe(SPEED_TEST_CHUNK_BYTES);
      for (let offset = 0; offset < chunk.length; offset += 1) {
        chunk[offset] = 0x20 + ((offset * 31 + 7) % 95);
      }
      response.setHeader("Content-Type", "application/octet-stream");
      response.setHeader("Cache-Control", "no-store");
      response.setHeader("X-Robots-Tag", "noindex");
      // No Content-Length: the stream is open-ended up to the cap, and a
      // declared length would let the browser finish early.

      const startedAt = Date.now();
      let written = 0;
      // The pre-flight claim above already paid for the first step.
      let chargedBytes = STREAM_BUDGET_ACCOUNTING_STEP_BYTES;

      while (written < SPEED_TEST_STREAM_MAX_BYTES && !response.writableEnded && !response.destroyed) {
        // Charge the budget a MiB at a time, for bytes actually written. A
        // refusal here cannot be a status code — the headers went out with the
        // first chunk — so the response is simply ended; touching a header at
        // this point throws ERR_HTTP_HEADERS_SENT and destroys the socket,
        // which surfaced to the client as a truncated 200 plus a
        // `TypeError: terminated` instead of a usable answer.
        if (written - chargedBytes >= STREAM_BUDGET_ACCOUNTING_STEP_BYTES) {
          const step = written - chargedBytes;
          chargedBytes = written;
          const retryAfterSec = claimStreamBytes(clientKey, step);
          if (retryAfterSec !== null) {
            response.end();
            return;
          }
        }

        written += chunk.length;
        if (!response.write(chunk)) {
          await waitForDrain(response);
        }
        // The client aborting is the normal end of a probe, not an error.
        if (request.aborted || response.destroyed) return;

        // Pace the response: without this a single request could saturate a
        // gigabit line by itself, which is neither needed by the measurement
        // (three streams) nor safe for egress.
        const expectedMs = (written / STREAM_PACED_BYTES_PER_SEC) * 1000;
        const elapsedMs = Date.now() - startedAt;
        if (elapsedMs < expectedMs) {
          await sleepMs(Math.min(250, Math.round(expectedMs - elapsedMs)));
        }
      }

      if (!response.writableEnded && !response.destroyed) {
        response.end();
      }
    } finally {
      releaseStreamSlot(clientKey);
    }
  }));

  app.get("/api/providers", asyncRoute(async (_request, response) => {
    response.json(await getLoginProviders());
  }));

  app.get("/api/session", asyncRoute(async (request, response) => {
    response.setHeader("Cache-Control", "no-store");
    response.json(await getSession(request, response).resolveBrowserSession());
  }));

  app.post("/api/auth/qr/start", asyncRoute(async (request, response) => {
    const challenge = await getSession(request, response).startDeviceLogin(
      request.body?.providerIdpId,
      typeof request.body?.previousAttemptId === "string" ? request.body.previousAttemptId : undefined,
    );
    response.json(challenge);
  }));

  app.post("/api/auth/qr/poll", asyncRoute(async (request, response) => {
    const attemptId = String(request.body?.attemptId ?? "");
    if (!attemptId) throw Object.assign(new Error("Missing QR login attempt."), { statusCode: 400 });
    response.json(await getSession(request, response).pollDeviceLogin(attemptId));
  }));

  app.post("/api/auth/qr/cancel", asyncRoute(async (request, response) => {
    getSession(request, response).cancelDeviceLogin(String(request.body?.attemptId ?? ""));
    response.status(204).end();
  }));

  // --- AI player -----------------------------------------------------------
  // Both routes require a signed-in NVIDIA session, not just the access
  // password: the provider key is billed to the operator, so an anonymous
  // caller must never be able to spend it.
  app.get("/api/ai/status", asyncRoute(async (request, response) => {
    response.setHeader("Cache-Control", "no-store");
    await getSession(request, response).requireAuth();
    response.json(describeAiPlayerStatus());
  }));

  /**
   * Shared error shape for the AI routes.
   *
   * `AiPlayerError` carries the code, HTTP status and (for rate limits) the
   * retry hint; anything else is a genuine bug and rethrows into the generic
   * handler so it is logged once, in one place.
   */
  const sendAiError = (error: unknown, response: import("express").Response): boolean => {
    if (!(error instanceof AiPlayerError)) return false;
    if (error.retryAfterSeconds !== undefined) {
      response.setHeader("Retry-After", String(error.retryAfterSeconds));
    }
    response.status(error.statusCode).json(error.toBody());
    return true;
  };

  app.post("/api/ai/decide", asyncRoute(async (request, response) => {
    response.setHeader("Cache-Control", "no-store");
    const auth = await getSession(request, response).requireAuth();
    // A stable per-account key for the daily cap; the NVIDIA user id is the
    // only identity this app has, and it is not the API key.
    const userId = auth.user.userId;
    try {
      response.json(await requestAiPlayerDecision(request.body, userId));
    } catch (error) {
      if (!sendAiError(error, response)) throw error;
    }
  }));

  app.post("/api/ai/chat", asyncRoute(async (request, response) => {
    response.setHeader("Cache-Control", "no-store");
    const auth = await getSession(request, response).requireAuth();
    try {
      response.json(await requestAiPlayerChat(request.body, auth.user.userId));
    } catch (error) {
      if (!sendAiError(error, response)) throw error;
    }
  }));

  app.post("/api/logout", asyncRoute(async (request, response) => {
    getSession(request, response).logout();
    response.status(204).end();
  }));

  app.get("/api/bootstrap", asyncRoute(async (request, response) => {
    const state = getSession(request, response);
    const auth = await state.requireAuth();
    const token = auth.tokens.idToken ?? auth.tokens.accessToken;
    const { regions, vpcId } = await state.regions();
    const subscription = await fetchSubscription(token, auth.user.userId, vpcId ?? undefined).catch(() => null);
    response.json({ session: state.publicSession(), regions, subscription });
  }));

  app.get("/api/regions", asyncRoute(async (request, response) => {
    response.json((await getSession(request, response).regions()).regions);
  }));

  app.get("/api/subscription", asyncRoute(async (request, response) => {
    const state = getSession(request, response);
    const auth = await state.requireAuth();
    const token = auth.tokens.idToken ?? auth.tokens.accessToken;
    const { vpcId } = await state.regions();
    response.json(await fetchSubscription(token, auth.user.userId, vpcId ?? undefined));
  }));

  app.get("/api/library", asyncRoute(async (request, response) => {
    const state = getSession(request, response);
    const auth = await state.requireAuth();
    const token = auth.tokens.idToken ?? auth.tokens.accessToken;
    const games = await fetchLibraryGamesUncached(token, auth.provider.streamingServiceUrl);
    response.json({ games });
  }));

  /**
   * The hero carousel, served before the catalogue rather than after it.
   *
   * The home page used to get its featured titles from `/api/catalog` — i.e.
   * after the whole catalogue had been paged, enriched and merged — so the
   * banner sat on its skeleton for as long as the slowest of those took, even
   * though the grid below it was already drawn. This route returns the cached
   * featured list immediately (stale is fine: it is one request ahead of the
   * refresh below) and a cheap MARQUEE fetch otherwise.
   */
  app.get("/api/catalog/featured", asyncRoute(async (request, response) => {
    const state = getSession(request, response);
    const auth = await state.requireAuth();
    const token = auth.tokens.idToken ?? auth.tokens.accessToken;
    const games = await fetchFeaturedGames(
      token,
      auth.provider.streamingServiceUrl,
      auth.user.userId,
    );
    // `no-store`, not `private, max-age=60`.
    //
    // The response depends on who is asking, but the browser's HTTP cache is
    // keyed by URL — `private` keeps it out of shared proxies while still
    // letting *this* browser reuse it. Switching accounts within the cache
    // window would then show account A's carousel to account B (and B would
    // save it in its own snapshot). The client already keeps its own copy in
    // localStorage, which is per-account, so nothing is lost by refusing to
    // cache the HTTP response at all.
    response.setHeader("Cache-Control", "no-store");
    response.json({ games });
  }));

  app.get("/api/catalog", asyncRoute(async (request, response) => {
    const state = getSession(request, response);
    const auth = await state.requireAuth();
    const input: CatalogBrowseRequest = {
      token: auth.tokens.idToken ?? auth.tokens.accessToken,
      providerStreamingBaseUrl: auth.provider.streamingServiceUrl,
      searchQuery: typeof request.query.q === "string" ? request.query.q : undefined,
      fetchCount: 100,
    };
    // Account-scoped: see the note on /api/catalog/featured.
    response.setHeader("Cache-Control", "no-store");
    response.json(await browseCatalogUncached(input));
  }));

  app.get("/api/public-games", asyncRoute(async (_request, response) => {
    response.json(await fetchPublicGamesUncached());
  }));

  app.post("/api/resolve-launch-id", asyncRoute(async (request, response) => {
    const state = getSession(request, response);
    const auth = await state.requireAuth();
    const appId = await resolveLaunchAppId(
      auth.tokens.idToken ?? auth.tokens.accessToken,
      String(request.body?.appIdOrUuid ?? ""),
      auth.provider.streamingServiceUrl,
    );
    response.json({ appId });
  }));

  app.post("/api/resolve-store-url", asyncRoute(async (request, response) => {
    const state = getSession(request, response);
    const auth = await state.requireAuth();
    const url = await resolveStoreUrl(
      auth.tokens.idToken ?? auth.tokens.accessToken,
      String(request.body?.appIdOrUuid ?? ""),
      auth.provider.streamingServiceUrl,
      {
        variantId: request.body?.variantId,
        store: request.body?.store,
      },
    );
    response.json({ url });
  }));

  app.post("/api/mark-owned", asyncRoute(async (request, response) => {
    const state = getSession(request, response);
    const auth = await state.requireAuth();
    const token = auth.tokens.idToken ?? auth.tokens.accessToken;
    const result = await markGameOwned({
      token,
      userId: auth.user.userId,
      variantId: String(request.body?.variantId ?? ""),
      providerStreamingBaseUrl: auth.provider.streamingServiceUrl,
      tokens: [auth.tokens.idToken, auth.tokens.accessToken],
    });
    response.json(result);
  }));

  app.get("/api/active-sessions", asyncRoute(async (request, response) => {
    const state = getSession(request, response);
    const auth = await state.requireAuth();
    const active = await getActiveSessions(
      auth.tokens.idToken ?? auth.tokens.accessToken,
      auth.provider.streamingServiceUrl,
    );
    for (const item of active) state.addActiveSession(item.sessionId);
    response.json({ sessions: active });
  }));

  app.post("/api/stream/create", asyncRoute(async (request, response) => {
    const state = getSession(request, response);
    const auth = await state.requireAuth();
    const requestedId = String(request.body?.appId ?? "");
    const appId = await resolveLaunchAppId(
      auth.tokens.idToken ?? auth.tokens.accessToken,
      requestedId,
      auth.provider.streamingServiceUrl,
    );
    if (!appId) throw Object.assign(new Error("This game does not expose a launchable GFN app ID."), { statusCode: 400 });

    const input = request.body as Omit<SessionCreateRequest, "token" | "appId">;
    // The visitor's region choice arrives as streamingBaseUrl. Honour it when it is a
    // genuine NVIDIA CloudMatch base; otherwise fall back to the provider default so a
    // tampered value can never redirect the token-bearing launch request.
    const rawRequestedBase = String(input.streamingBaseUrl ?? "").trim();
    // Normalize only a non-empty request: normalizeCloudMatchBaseUrl("") would
    // produce the garbage "https:/" and log a bogus rejection on every launch
    // that legitimately omits the field.
    const requestedBase = rawRequestedBase ? normalizeCloudMatchBaseUrl(rawRequestedBase) : "";
    const streamingBaseUrl = isTrustedCloudMatchBase(requestedBase)
      ? requestedBase
      : auth.provider.streamingServiceUrl;
    if (requestedBase && streamingBaseUrl !== requestedBase) {
      console.warn(`[API] Ignoring untrusted streamingBaseUrl override: ${requestedBase}`);
    }
    const session = await createSession({
      ...input,
      appId,
      token: auth.tokens.idToken ?? auth.tokens.accessToken,
      streamingBaseUrl,
      internalTitle: String(input.internalTitle || appId),
      settings: { ...input.settings, clientMode: "web", transportMode: "webrtc" },
    });
    state.addActiveSession(session.sessionId);
    response.json(session);
  }));

  app.post("/api/stream/poll", asyncRoute(async (request, response) => {
    const state = getSession(request, response);
    const input = request.body as SessionPollRequest;
    if (!state.ownsActiveSession(input.sessionId)) {
      throw Object.assign(new Error("This stream does not belong to the current browser session."), { statusCode: 403 });
    }
    const auth = await state.requireAuth();
    const session = await pollSession({
      ...input,
      token: auth.tokens.idToken ?? auth.tokens.accessToken,
      streamingBaseUrl: input.streamingBaseUrl ?? auth.provider.streamingServiceUrl,
    });
    response.json(session);
  }));

  app.post("/api/stream/report-ad", asyncRoute(async (request, response) => {
    const state = getSession(request, response);
    const input = request.body as SessionAdReportRequest;
    if (!state.ownsActiveSession(input.sessionId)) {
      throw Object.assign(new Error("This stream does not belong to the current browser session."), { statusCode: 403 });
    }
    const auth = await state.requireAuth();
    response.json(await reportSessionAd({
      ...input,
      token: auth.tokens.idToken ?? auth.tokens.accessToken,
      streamingBaseUrl: input.streamingBaseUrl ?? auth.provider.streamingServiceUrl,
    }));
  }));

  app.post("/api/stream/claim", asyncRoute(async (request, response) => {
    const state = getSession(request, response);
    const auth = await state.requireAuth();
    const input = request.body as SessionClaimRequest;
    const claimed = await claimSession({
      ...input,
      token: auth.tokens.idToken ?? auth.tokens.accessToken,
      streamingBaseUrl: input.streamingBaseUrl ?? auth.provider.streamingServiceUrl,
      settings: input.settings ? { ...input.settings, clientMode: "web", transportMode: "webrtc" } : undefined,
    });
    state.addActiveSession(claimed.sessionId);
    response.json(claimed);
  }));

  app.post("/api/stream/stop", asyncRoute(async (request, response) => {
    const state = getSession(request, response);
    const input = request.body as SessionStopRequest;
    if (!state.ownsActiveSession(input.sessionId)) {
      throw Object.assign(new Error("This stream does not belong to the current browser session."), { statusCode: 403 });
    }
    const auth = await state.requireAuth();
    await stopSession({
      ...input,
      token: auth.tokens.idToken ?? auth.tokens.accessToken,
      streamingBaseUrl: input.streamingBaseUrl ?? auth.provider.streamingServiceUrl,
    });
    state.removeActiveSession(input.sessionId);
    response.status(204).end();
  }));
}
