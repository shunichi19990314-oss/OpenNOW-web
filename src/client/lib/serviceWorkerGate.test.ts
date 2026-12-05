import { createContext, runInContext } from "node:vm";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

/**
 * The site password gate answers navigations with `402` and its own form. The
 * service worker used to treat every non-ok navigation as a failure and swap in
 * the cached app shell — which would look like an unlocked site (and then sit in
 * the profile cache after the password was lifted). These assertions drive the
 * real `public/sw.js` fetch handler.
 */

const source = readFileSync(fileURLToPath(new URL("../../../public/sw.js", import.meta.url)), "utf8");

interface SwHarness {
  /** Runs the worker's fetch handler for a navigation and returns the response. */
  navigate: (path: string) => Promise<Response>;
}

function createHarness(networkResponse: () => Response): SwHarness {
  const listeners: Record<string, (event: never) => void> = {};
  
  const context = createContext(
    {
      self: {
        addEventListener: (type: string, handler: (event: never) => void) => {
          listeners[type] = handler;
        },
        skipWaiting: () => undefined,
        clients: { claim: () => undefined },
        location: { origin: "https://opennow.test" },
      },
      caches: {
        open: async () => ({ put: async () => undefined, addAll: async () => undefined }),
        match: async () => undefined,
        keys: async () => [],
        delete: async () => true,
      },
      fetch: async () => networkResponse(),
      Response,
      URL,
      console,
    },
  );
  runInContext(source, context);

  return {
    navigate: async (path: string): Promise<Response> => {
      let pending: Promise<Response> | undefined;
      listeners.fetch({
        request: { method: "GET", mode: "navigate", url: `https://opennow.test${path}`, headers: {} },
        respondWith: (value: Promise<Response>) => {
          pending = value;
        },
      } as never);
      if (!pending) throw new Error("The fetch handler did not respond.");
      return pending;
    },
  };
}

describe("service worker and the password gate", () => {
  it("passes the 402 gate page through instead of the cached shell", async () => {
    const gatePage = new Response("<form>パスワード</form>", {
      status: 402,
      headers: { "Content-Type": "text/html" },
    });
    const response = await createHarness(() => gatePage).navigate("/");
    expect(response).toBe(gatePage);
    expect(response.status).toBe(402);
  });

  it("still falls back to the cached shell for real server errors", async () => {
    // 5xx の HTML は Railway の再デプロイ中に普通に返る。ここでは従来どおり
    // シェルのフォールバック（キャッシュが無い環境では 503）に落ちることだけ見る。
    const response = await createHarness(() => new Response("boom", { status: 500 })).navigate("/");
    expect(response.status).toBe(503);
  });
});
