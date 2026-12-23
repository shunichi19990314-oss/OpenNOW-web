import { createHmac } from "node:crypto";

import { describe, expect, it } from "vitest";

import { handleRequest, verifyToken } from "./worker.js";

const SECRET = "test-secret-for-worker-tests";
const ORIGIN = "https://app.example.com";
const env = { SPEEDTEST_SECRET: SECRET, ALLOWED_ORIGINS: ORIGIN };

function mintToken(expOffsetSec = 60, secret = SECRET) {
  const payload = Buffer.from(
    JSON.stringify({ exp: Math.floor(Date.now() / 1000) + expOffsetSec, nonce: "test" }),
  );
  const signature = createHmac("sha256", secret).update(payload).digest();
  return `${payload.toString("base64url")}.${signature.toString("base64url")}`;
}

function request(path, headers = {}, method = "GET") {
  return new Request(`https://worker.example.com${path}`, { method, headers });
}

describe("speedtest-stream worker token check", () => {
  it("accepts a fresh token", async () => {
    expect(await verifyToken(mintToken(), SECRET)).toBe(true);
  });

  it("rejects expired, tampered and missing tokens", async () => {
    expect(await verifyToken(mintToken(-10), SECRET)).toBe(false);
    expect(await verifyToken(mintToken(60, "wrong-secret"), SECRET)).toBe(false);
    expect(await verifyToken(mintToken().slice(0, -2) + "xx", SECRET)).toBe(false);
    expect(await verifyToken(null, SECRET)).toBe(false);
    expect(await verifyToken("not-a-token", SECRET)).toBe(false);
  });
});

describe("speedtest-stream worker handler", () => {
  it("refuses requests without a valid token", async () => {
    expect((await handleRequest(request("/"), env)).status).toBe(403);
    expect((await handleRequest(request("/?token=bad"), env)).status).toBe(403);
  });

  it("refuses an unlisted origin even with a valid token", async () => {
    const response = await handleRequest(
      request(`/?token=${mintToken()}`, { Origin: "https://evil.example.com" }),
      env,
    );
    expect(response.status).toBe(403);
    expect(response.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("answers preflight only for listed origins", async () => {
    const ok = await handleRequest(request("/", { Origin: ORIGIN }, "OPTIONS"), env);
    expect(ok.status).toBe(204);
    expect(ok.headers.get("access-control-allow-origin")).toBe(ORIGIN);
    const ng = await handleRequest(
      request("/", { Origin: "https://evil.example.com" }, "OPTIONS"),
      env,
    );
    expect(ng.status).toBe(403);
    expect(ng.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("streams paced bytes for a listed origin with a valid token", async () => {
    const response = await handleRequest(
      request(`/?token=${mintToken()}`, { Origin: ORIGIN }),
      env,
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("access-control-allow-origin")).toBe(ORIGIN);
    expect(response.headers.get("content-type")).toBe("application/octet-stream");
    const reader = response.body.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    expect(first.value.byteLength).toBe(4 * 1024 * 1024);
    await reader.cancel();
  });

  it("paces chunks to about 12.5 MB/s", async () => {
    const response = await handleRequest(
      request(`/?token=${mintToken()}`, { Origin: ORIGIN }),
      env,
    );
    const reader = response.body.getReader();
    const started = Date.now();
    let total = 0;
    // 24 MiB at 12.5 MB/s takes ~1.9 s (first chunk leaves immediately); an unpaced stream would deliver it
    // in a few milliseconds.
    while (total < 24 * 1024 * 1024) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
    }
    const elapsedMs = Date.now() - started;
    await reader.cancel();
    expect(total).toBeGreaterThanOrEqual(24 * 1024 * 1024);
    expect(elapsedMs).toBeGreaterThan(1_200);
    expect(elapsedMs).toBeLessThan(4_000);
  });
});
