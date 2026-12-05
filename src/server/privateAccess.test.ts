import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * The site used to be locked with the browser's Basic auth dialog. That dialog
 * is browser chrome (it looks like a broken page on mobile) and cannot say
 * anything useful when the password is wrong, so the gate is now an in-app
 * password screen: the server answers HTML with a form, and the unlocked state
 * lives in a signed cookie. These tests pin the pieces that decide that.
 *
 * The module reads its configuration at load time (that is what keeps the
 * password out of every request path), so each case re-imports it after
 * setting the environment.
 */

const originalEnv = { ...process.env };

afterEach(() => {
  vi.resetModules();
  for (const key of Object.keys(process.env)) {
    if (!(key in originalEnv)) delete process.env[key];
  }
  Object.assign(process.env, originalEnv);
});

async function loadGate(password: string | null): Promise<typeof import("./privateAccess")> {
  if (password === null) delete process.env.OPENNOW_ACCESS_PASSWORD;
  else process.env.OPENNOW_ACCESS_PASSWORD = password;
  vi.resetModules();
  return import("./privateAccess");
}

function requestWithCookie(cookie?: string): { headers: Record<string, string> } {
  return { headers: cookie ? { cookie } : {} };
}

describe("private access gate", () => {
  it("is off until a password is configured", async () => {
    const gate = await loadGate(null);
    expect(gate.isPrivateAccessEnabled()).toBe(false);
    expect(gate.verifyAccessPassword("anything")).toBe(true);
    expect(gate.isPrivateAccessAuthorized(requestWithCookie())).toBe(true);
  });

  it("accepts only the configured password", async () => {
    const gate = await loadGate("家族のパスワード");
    expect(gate.isPrivateAccessEnabled()).toBe(true);
    expect(gate.verifyAccessPassword("家族のパスワード")).toBe(true);
    expect(gate.verifyAccessPassword("ちがう")).toBe(false);
    expect(gate.verifyAccessPassword("")).toBe(false);
  });

  it("issues a signed token that opens the gate and expires", async () => {
    const gate = await loadGate("test-password");
    const token = gate.issueAccessToken(Date.now());
    expect(gate.isAccessTokenValid(token)).toBe(true);
    expect(gate.isPrivateAccessAuthorized(requestWithCookie(`opennow_access=${encodeURIComponent(token)}`))).toBe(true);

    // 期限切れ: 署名は正しいが、もう通らない。
    expect(gate.isAccessTokenValid(token, Date.now() + 400 * 24 * 60 * 60 * 1000)).toBe(false);
  });

  it("rejects a tampered token instead of trusting its expiry", async () => {
    const gate = await loadGate("test-password");
    const token = gate.issueAccessToken();
    const [version, expiry, signature] = token.split(".");
    const extended = `${version}.${Number(expiry) + 10_000_000}.${signature}`;
    expect(gate.isAccessTokenValid(extended)).toBe(false);
    expect(gate.isAccessTokenValid(`${version}.${expiry}.${signature.slice(0, -2)}xx`)).toBe(false);
    expect(gate.isAccessTokenValid(undefined)).toBe(false);
    expect(gate.isAccessTokenValid("v2.1.abc")).toBe(false);
  });

  it("invalidates outstanding cookies when the password changes", async () => {
    const before = await loadGate("old-password");
    const token = before.issueAccessToken();

    const after = await loadGate("new-password");
    // 署名鍵はパスワードから導出されるので、変更後は古いクッキーが通らない。
    expect(after.isAccessTokenValid(token)).toBe(false);
  });

  it("renders the in-app password form, never a browser dialog", async () => {
    const gate = await loadGate("test-password");
    const html = gate.renderAccessGate({ next: "/library" });
    expect(html).toContain('name="password"');
    expect(html).toContain('type="password"');
    expect(html).toContain('action="/api/access/unlock"');
    expect(html).toContain('value="/library"');
    // 間違えたときに画面内で理由を出す（Basic 認証では不可能だった）。
    expect(gate.renderAccessGate({ error: "パスワードが正しくありません。" })).toContain('role="alert"');
  });

  it("escapes the values it interpolates into the gate", async () => {
    const gate = await loadGate("test-password");
    const html = gate.renderAccessGate({ error: '<script>alert(1)</script>', next: "/x" });
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).toContain("&lt;script&gt;");
  });

  it("only redirects back to a same-site path after unlocking", async () => {
    const gate = await loadGate("test-password");
    expect(gate.sanitizeRedirectTarget("/library")).toBe("/library");
    expect(gate.sanitizeRedirectTarget("/?game=abc")).toBe("/?game=abc");
    for (const hostile of ["https://evil.example", "//evil.example", "/\\evil.example", "", undefined, "javascript:alert(1)"]) {
      expect(gate.sanitizeRedirectTarget(hostile)).toBe("/");
    }
  });
});
