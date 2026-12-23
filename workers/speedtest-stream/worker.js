// Saturation stream for the Wi-Fi diagnostics page.
//
// The diagnostics page holds the visitor's link busy with three parallel
// downloads while it probes latency under load. Serving those bytes from the
// app server bills the operator's metered egress (~340 MB per run), so this
// Worker serves them instead: the app server only mints a short-lived token
// (GET /api/speedtest/stream-token) and the browser downloads from here.
//
// Env:
//   SPEEDTEST_SECRET  shared secret used to verify tokens (secret_text)
//   ALLOWED_ORIGINS   comma-separated origins allowed to read the stream
//
// Token format: base64url(payloadJson) + "." + base64url(hmacSha256(payloadJson))
// where payloadJson is {"exp":<unix seconds>,"nonce":"..."}.

const PACED_BYTES_PER_SEC = 12_500_000; // ~100 Mbps per stream
const MAX_RESPONSE_BYTES = 128 * 1024 * 1024;
// 1 MiB chunks: with small chunks the stream becomes one chunk per network
// round trip (the runtime only pulls again once the socket drains), which
// caps throughput well under the pacing rate on higher-latency paths.
const CHUNK_BYTES = 4 * 1024 * 1024;

let pattern = null;
function getPattern() {
  if (pattern) return pattern;
  // Incompressible filler, generated once per isolate and reused for every
  // chunk so a stream costs almost no CPU (the free plan allows 10 ms).
  pattern = new Uint8Array(CHUNK_BYTES);
  for (let offset = 0; offset < CHUNK_BYTES; offset += 65_536) {
    crypto.getRandomValues(pattern.subarray(offset, offset + 65_536));
  }
  return pattern;
}

function base64UrlDecode(text) {
  const padded = text.replace(/-/g, "+").replace(/_/g, "/")
    + "=".repeat((4 - (text.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a[i] ^ b[i];
  return diff === 0;
}

export async function verifyToken(token, secret, nowSec = Math.floor(Date.now() / 1000)) {
  if (!token || !secret) return false;
  const dot = token.indexOf(".");
  if (dot <= 0) return false;
  let payloadBytes;
  let signature;
  try {
    payloadBytes = base64UrlDecode(token.slice(0, dot));
    signature = base64UrlDecode(token.slice(dot + 1));
  } catch {
    return false;
  }
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
  );
  const expected = new Uint8Array(await crypto.subtle.sign("HMAC", key, payloadBytes));
  if (!timingSafeEqual(signature, expected)) return false;
  try {
    const payload = JSON.parse(new TextDecoder().decode(payloadBytes));
    return typeof payload.exp === "number" && payload.exp >= nowSec;
  } catch {
    return false;
  }
}

function allowedOrigins(env) {
  return (env.ALLOWED_ORIGINS ?? "")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);
}

function corsHeaders(origin) {
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Max-Age": "600",
    Vary: "Origin",
  };
}

function pacedStream() {
  const chunk = getPattern();
  let sent = 0;
  let startedAt = null;
  let cancelled = false;
  let pulling = null;
  async function doPull(controller) {
    if (cancelled) return;
    if (startedAt === null) startedAt = Date.now();
    // Pace by elapsed time: enqueue only what should have left by now
    // (plus a small allowance so the first chunk leaves immediately),
    // waiting instead of spinning when ahead.
    for (;;) {
      if (sent >= MAX_RESPONSE_BYTES) {
        controller.close();
        return;
      }
      const elapsedSec = (Date.now() - startedAt) / 1000;
      const due = Math.min(
        MAX_RESPONSE_BYTES,
        Math.floor(elapsedSec * PACED_BYTES_PER_SEC) + 1024 * 1024,
      );
      if (sent < due) break;
      const waitMs = Math.min(
        50,
        Math.max(1, ((sent - due) / PACED_BYTES_PER_SEC) * 1000),
      );
      await new Promise((resolve) => setTimeout(resolve, waitMs));
      if (cancelled) return;
    }
    const size = Math.min(CHUNK_BYTES, MAX_RESPONSE_BYTES - sent);
    controller.enqueue(size === CHUNK_BYTES ? chunk : chunk.subarray(0, size));
    sent += size;
  }
  return new ReadableStream({
    pull(controller) {
      // Some runtimes call pull again before the previous pull settles when
      // filling the high-water mark; without serialization those calls would
      // each pass the pacing check and burst several chunks at once.
      if (!pulling) {
        pulling = doPull(controller).finally(() => { pulling = null; });
      }
      return pulling;
    },
    cancel() {
      cancelled = true;
    },
  }, { highWaterMark: 4 });
}

export async function handleRequest(request, env) {
  const origin = request.headers.get("Origin");
  const origins = allowedOrigins(env);
  const originAllowed = origin !== null && origins.includes(origin);

  if (request.method === "OPTIONS") {
    if (!originAllowed) return new Response(null, { status: 403 });
    return new Response(null, { status: 204, headers: corsHeaders(origin) });
  }
  if (request.method !== "GET") {
    return new Response("Method Not Allowed", { status: 405 });
  }
  // Browsers always send Origin on a cross-origin fetch; a present-but-unlisted
  // origin is refused outright. No Origin (curl, health checks) still needs a
  // valid token below.
  if (origin !== null && !originAllowed) {
    return new Response("Forbidden", { status: 403 });
  }
  const token = new URL(request.url).searchParams.get("token");
  if (!(await verifyToken(token, env.SPEEDTEST_SECRET))) {
    return new Response("Forbidden", { status: 403 });
  }
  return new Response(pacedStream(), {
    headers: {
      "Content-Type": "application/octet-stream",
      "Content-Encoding": "identity",
      "Cache-Control": "no-store, no-transform",
      "X-Content-Type-Options": "nosniff",
      ...(originAllowed ? corsHeaders(origin) : {}),
    },
  });
}

export default {
  fetch(request, env) {
    return handleRequest(request, env);
  },
};
