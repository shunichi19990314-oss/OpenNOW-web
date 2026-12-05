import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { Request, RequestHandler, Response } from "express";

/**
 * Site-wide password gate ("家族・身内だけで使う" 想定の簡易ロック).
 *
 * `OPENNOW_ACCESS_PASSWORD` を設定すると、サイト全体がパスワード入力画面の
 * 背後に隠れる。認証はブラウザの Basic 認証ダイアログではなく **サイト内の
 * フォーム** で行う:
 *
 *   GET  /                      -> 402 + パスワード画面（アプリ本体は返さない）
 *   POST /api/access/unlock     -> パスワード照合。成功で HttpOnly クッキー
 *   GET  /api/access/status     -> 画面側が「解除済みか」を確認する
 *   POST /api/access/lock       -> 解除を取り消す（共有端末向け）
 *
 * クッキーにはパスワードそのものを入れず、サーバー側の秘密鍵で署名した期限付き
 * トークン（v1.<expiry>.<HMAC>）を入れる。パスワードを変更すると署名鍵が変わる
 * ので、既存のクッキーは自動的に無効になる。
 */

const PASSWORD = process.env.OPENNOW_ACCESS_PASSWORD ?? "";
const COOKIE_NAME = "opennow_access";
const COOKIE_PATH = "/";
/** 既定の解除保持期間: 30 日。 */
const DEFAULT_SESSION_TTL_SECONDS = 30 * 24 * 60 * 60;
const TOKEN_VERSION = "v1";

/** Attribute name used to tag responses the browser would otherwise cache. */
export const PRIVATE_ACCESS_CACHE_BUST_HEADER = "X-OpenNOW-Private-Access";
/** The gate answers 402 so the SPA shell is never treated as a normal page. */
export const PRIVATE_ACCESS_STATUS = 402;

function readTtlSeconds(): number {
  const raw = Number(process.env.OPENNOW_ACCESS_SESSION_TTL_SECONDS);
  if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_SESSION_TTL_SECONDS;
  // 上限 1 年: それ以上は「次に開いたときには解除されている」体験より
  // セキュリティを優先する。
  return Math.min(Math.floor(raw), 365 * 24 * 60 * 60);
}

/**
 * 署名鍵。SESSION_SECRET があればそれを使い、無ければパスワードから導出する。
 * どちらの場合もパスワード変更でトークンが失効するよう、パスワードも混ぜる。
 */
const signingKey = createHmac("sha256", process.env.SESSION_SECRET?.trim() || "opennow-access")
  .update(`opennow-access-v1:${PASSWORD}`)
  .digest();

function safeEqual(left: string, right: string): boolean {
  const leftBytes = Buffer.from(left, "utf8");
  const rightBytes = Buffer.from(right, "utf8");
  if (leftBytes.length !== rightBytes.length) return false;
  return timingSafeEqual(leftBytes, rightBytes);
}

function hmac(value: string): string {
  return createHmac("sha256", signingKey).update(value).digest("base64url");
}

export function isPrivateAccessEnabled(): boolean {
  return PASSWORD.length > 0;
}

/** Constant-time password check (also matches the length-independent path). */
export function verifyAccessPassword(candidate: string): boolean {
  if (!isPrivateAccessEnabled()) return true;
  // 長さが違っても同じだけ時間を使う: 短い入力で即 false を返すと長さが漏れる。
  const expected = createHash("sha256").update(PASSWORD).digest();
  const actual = createHash("sha256").update(candidate).digest();
  return timingSafeEqual(expected, actual);
}

function parseCookies(value: string | undefined): Record<string, string> {
  return Object.fromEntries((value ?? "").split(";").flatMap((item) => {
    const index = item.indexOf("=");
    if (index < 1) return [];
    const name = item.slice(0, index).trim();
    const rawValue = item.slice(index + 1).trim();
    try {
      return [[name, decodeURIComponent(rawValue)]];
    } catch {
      return [];
    }
  }));
}

export function issueAccessToken(now = Date.now()): string {
  const expiry = Math.floor(now / 1000) + readTtlSeconds();
  const payload = `${TOKEN_VERSION}.${expiry}`;
  return `${payload}.${hmac(payload)}`;
}

export function isAccessTokenValid(token: string | undefined, now = Date.now()): boolean {
  if (!token) return false;
  const segments = token.split(".");
  if (segments.length !== 3 || segments[0] !== TOKEN_VERSION) return false;
  const [version, rawExpiry, signature] = segments;
  const expiry = Number(rawExpiry);
  if (!Number.isFinite(expiry) || expiry <= 0) return false;
  if (expiry * 1000 <= now) return false;
  return safeEqual(signature, hmac(`${version}.${rawExpiry}`));
}

export function readAccessToken(request: Pick<Request, "headers">): string | undefined {
  return parseCookies(request.headers.cookie)[COOKIE_NAME];
}

export function isPrivateAccessAuthorized(request: Pick<Request, "headers">): boolean {
  if (!isPrivateAccessEnabled()) return true;
  return isAccessTokenValid(readAccessToken(request));
}

/**
 * Paths that must stay reachable without the gate cookie: the operator's
 * health probe, the gate's own endpoints, and the two files the in-gate screen
 * needs (the wordmark and the manifest). Everything else — including the SPA
 * bundle, the API and the signaling upgrade — stays behind the gate.
 */
const OPEN_PATHS = new Set([
  "/api/health",
  "/api/access/status",
  "/api/access/unlock",
  "/api/access/lock",
  "/opennow-logo-mark.png",
  "/pwa-192.png",
  "/favicon.ico",
  "/manifest.webmanifest",
]);

function isOpenPath(path: string): boolean {
  return OPEN_PATHS.has(path);
}

function isDocumentRequest(request: Request): boolean {
  return request.method === "GET"
    && !request.path.startsWith("/api/")
    && (request.headers.accept ?? "").includes("text/html");
}

function setNoStore(response: Response): void {
  response.setHeader("Cache-Control", "private, no-store");
  response.setHeader("Vary", "Cookie");
  response.setHeader(PRIVATE_ACCESS_CACHE_BUST_HEADER, "1");
}

export function setAccessCookie(response: Response, token: string): void {
  response.cookie(COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    // Cookie の寿命はトークンの期限と揃える（サーバー側でも検証する）。
    maxAge: readTtlSeconds() * 1000,
    path: COOKIE_PATH,
  });
}

export function clearAccessCookie(response: Response): void {
  response.clearCookie(COOKIE_NAME, { path: COOKIE_PATH, sameSite: "lax" });
}

/** The in-app password screen (server-rendered so it needs no JS bundle). */
export function renderAccessGate(options: { error?: string; next?: string } = {}): string {
  const next = escapeAttribute(options.next ?? "/");
  const error = options.error
    ? `<p class="gate-error" role="alert">${escapeHtml(options.error)}</p>`
    : "";
  return `<!doctype html>
<html lang="ja">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />
    <meta name="robots" content="noindex, nofollow" />
    <meta name="theme-color" content="#080a0d" />
    <title>OpenNOW — パスワード</title>
    <link rel="icon" href="/opennow-logo-mark.png" />
    <style>${ACCESS_GATE_STYLES}</style>
  </head>
  <body>
    <main class="gate">
      <form class="gate-card" method="post" action="/api/access/unlock">
        <img class="gate-logo" src="/opennow-logo-mark.png" alt="" width="56" height="56" />
        <h1 class="gate-title">OpenNOW</h1>
        <p class="gate-lead">このサイトはパスワードで保護されています。パスワードを入力してください。</p>
        ${error}
        <label class="gate-label" for="gate-password">パスワード</label>
        <input
          id="gate-password"
          class="gate-input"
          type="password"
          name="password"
          autocomplete="current-password"
          autofocus
          required
        />
        <input type="hidden" name="next" value="${next}" />
        <button class="gate-submit" type="submit">開く</button>
      </form>
    </main>
  </body>
</html>`;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function escapeAttribute(value: string): string {
  return escapeHtml(value);
}

/** ログイン後の戻り先として妥当なパスだけを受け付ける（オープンリダイレクト防止）。 */
export function sanitizeRedirectTarget(raw: unknown): string {
  if (typeof raw !== "string") return "/";
  const trimmed = raw.trim();
  if (!trimmed.startsWith("/") || trimmed.startsWith("//") || trimmed.startsWith("/\\")) return "/";
  if (trimmed.includes("\n") || trimmed.includes("\r")) return "/";
  return trimmed;
}

export const accessGateInternals = {
  verifyAccessPassword,
  issueAccessToken,
  isAccessTokenValid,
  sanitizeRedirectTarget,
  parseCookies,
  COOKIE_NAME,
  readTtlSeconds,
};

/**
 * Express gate. Runs before everything else, so an unauthenticated visitor
 * cannot reach the SPA bundle, the API or the signaling upgrade.
 */
export const privateAccessMiddleware: RequestHandler = (request, response, next) => {
  if (!isPrivateAccessEnabled() || isOpenPath(request.path)) {
    next();
    return;
  }
  if (isPrivateAccessAuthorized(request)) {
    // 認証済みでもキャッシュには残さない: パスワード変更後やログアウト後に
    // 前の訪問者の画面が共有プロファイルから復元されるのを防ぐ。
    if (isDocumentRequest(request)) {
      setNoStore(response);
      response.setHeader("Vary", "Cookie");
    }
    next();
    return;
  }

  setNoStore(response);
  if (request.method === "GET" && request.path.startsWith("/api/")) {
    response.status(401).json({ error: "パスワードによるロックが解除されていません。" });
    return;
  }
  if (isDocumentRequest(request)) {
    response
      .status(PRIVATE_ACCESS_STATUS)
      .type("html")
      .send(renderAccessGate({ next: request.originalUrl }));
    return;
  }
  // 画面遷移以外（画像・アセット・WebSocket upgrade 等）は素直に 401。UI は
  // パスワード画面だけを表示しているので、ここに来るのは直接アクセスされた場合。
  response.status(401).json({ error: "パスワードによるロックが解除されていません。" });
};

const ACCESS_GATE_STYLES = `
  :root {
    color-scheme: dark;
    --bg: #080a0d;
    --surface: #10151b;
    --border: #232c37;
    --text: #eef2f7;
    --muted: #9aa7b8;
    --accent: #5ad1a4;
    --danger: #ff6b6b;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    min-height: 100dvh;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 24px;
    background:
      radial-gradient(ellipse at 18% 12%, rgba(90, 209, 164, 0.16), transparent 55%),
      radial-gradient(ellipse at 82% 88%, rgba(90, 209, 164, 0.10), transparent 50%),
      var(--bg);
    color: var(--text);
    font-family: "Inter", system-ui, -apple-system, "Hiragino Sans", "Noto Sans JP", sans-serif;
  }
  .gate { width: min(420px, 100%); }
  .gate-card {
    display: flex;
    flex-direction: column;
    gap: 14px;
    padding: 32px 28px 28px;
    border-radius: 20px;
    border: 1px solid var(--border);
    background: color-mix(in srgb, var(--surface) 92%, transparent);
    box-shadow: 0 24px 60px rgba(0, 0, 0, 0.45);
  }
  .gate-logo { width: 56px; height: 56px; border-radius: 14px; }
  .gate-title { margin: 0; font-size: 22px; letter-spacing: 0.16em; font-weight: 800; }
  .gate-lead { margin: 0; font-size: 14px; line-height: 1.7; color: var(--muted); }
  .gate-error {
    margin: 0;
    padding: 10px 12px;
    border-radius: 10px;
    border: 1px solid color-mix(in srgb, var(--danger) 45%, transparent);
    background: color-mix(in srgb, var(--danger) 12%, transparent);
    color: var(--danger);
    font-size: 13px;
  }
  .gate-label { font-size: 12px; letter-spacing: 0.08em; color: var(--muted); }
  .gate-input {
    width: 100%;
    padding: 13px 14px;
    /* 16px keeps iOS from zooming the field on focus. */
    font-size: 16px;
    color: var(--text);
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: 12px;
    outline: none;
  }
  .gate-input:focus { border-color: var(--accent); box-shadow: 0 0 0 3px color-mix(in srgb, var(--accent) 25%, transparent); }
  .gate-submit {
    margin-top: 4px;
    padding: 13px 16px;
    font-size: 15px;
    font-weight: 700;
    color: #04120c;
    background: var(--accent);
    border: 0;
    border-radius: 12px;
    cursor: pointer;
  }
  .gate-submit:hover { filter: brightness(1.06); }
  .gate-submit:active { transform: translateY(1px); }
`;
