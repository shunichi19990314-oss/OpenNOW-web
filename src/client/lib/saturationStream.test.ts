import { describe, expect, it } from "vitest";

import { resolveSaturationStreamTarget } from "./saturationStream";

function fakeFetch(response: Response | Error): typeof fetch {
  return (async () => {
    if (response instanceof Error) throw response;
    return response;
  }) as typeof fetch;
}

describe("resolveSaturationStreamTarget", () => {
  it("uses the Worker URL with the token when one is configured", async () => {
    const target = await resolveSaturationStreamTarget(
      undefined,
      fakeFetch(
        new Response(
          JSON.stringify({ url: "https://worker.example.com/", token: "abc.def", expiresAt: 1 }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      ),
    );
    expect(target.external).toBe(true);
    expect(target.urlForOpen()).toBe("https://worker.example.com/?token=abc.def");
    // Reopens reuse the same URL and token.
    expect(target.urlForOpen()).toBe("https://worker.example.com/?token=abc.def");
  });

  it("falls back to the same-origin stream when no Worker is configured", async () => {
    const target = await resolveSaturationStreamTarget(
      undefined,
      fakeFetch(new Response(JSON.stringify({ error: "not configured" }), { status: 404 })),
    );
    expect(target.external).toBe(false);
    expect(target.urlForOpen()).toMatch(/^\/api\/speedtest\/stream\?cb=\d+$/);
  });

  it("falls back when the token request fails or returns junk", async () => {
    const failed = await resolveSaturationStreamTarget(
      undefined,
      fakeFetch(new Error("network down")),
    );
    expect(failed.external).toBe(false);
    expect(failed.urlForOpen()).toContain("/api/speedtest/stream");

    const junk = await resolveSaturationStreamTarget(
      undefined,
      fakeFetch(new Response(JSON.stringify({ url: 42 }), { status: 200 })),
    );
    expect(junk.external).toBe(false);
  });
});
