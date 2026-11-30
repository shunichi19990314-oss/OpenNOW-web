import { createServer } from "node:http";
import { resolve } from "node:path";
import express from "express";

import { registerApi } from "./api";
import { attachSignalingBridge } from "./signalingBridge";
import { cacheManager } from "./services/cacheManager";
import { privateAccessMiddleware } from "./privateAccess";
import { resolveKeepAliveConfig, startKeepAlive } from "./keepAlive";
import { cookieSessionMiddleware } from "./sessionStore";

const app = express();
const server = createServer(app);
const port = Number(process.env.PORT ?? 3000);

app.disable("x-powered-by");
app.use(express.json({ limit: "1mb" }));
app.use(privateAccessMiddleware);
app.use("/api", cookieSessionMiddleware);
app.use((request, response, next) => {
  response.setHeader("Referrer-Policy", "same-origin");
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("X-Frame-Options", "DENY");
  // `display-capture` gates `getDisplayMedia()` and, in Chromium, the
  // MediaRecorder capture path the recorder uses. With the header spelling out
  // an allowlist and leaving `display-capture` out, the browser applies the
  // *default* allowlist, which is `self` — but a missing directive is also the
  // classic cause of `NotAllowedError` from a capture call inside an iframe or
  // a proxied preview host. Naming it, plus `microphone`, keeps every capture
  // the app actually performs explicitly permitted instead of implicit.
  response.setHeader(
    "Permissions-Policy",
    "microphone=(self), display-capture=(self), fullscreen=(self), camera=(), geolocation=(), payment=()",
  );
  if (process.env.NODE_ENV === "production") {
    response.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data: https:; connect-src 'self' https: ws: wss:; media-src 'self' blob:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'",
    );
  }
  if (request.path.startsWith("/api/")) response.setHeader("Cache-Control", "no-store");
  next();
});
/**
 * Header the browser client sends on every mutating API call.
 *
 * This is a CSRF guard, not authentication: browsers cannot set a custom header
 * cross-origin without a preflight, so requiring one blocks form/navigation
 * CSRF. See the exemption block below for why the AI routes opt out.
 */
const CLIENT_MARKER_HEADER = "x-opennow-client";

app.use((request, _response, next) => {
  if (request.method === "GET" || !request.path.startsWith("/api/")) {
    next();
    return;
  }
  if (request.header(CLIENT_MARKER_HEADER) === "web") {
    next();
    return;
  }

  // `/api/ai/*` is exempt, and the reason is worth writing down because the
  // obvious fix (send the header from the browser) is not enough on its own.
  //
  // The streaming page runs inside fullscreen/pointer-lock, so visitors often
  // end up in a separate window (PWA window or a second tab) from the settings
  // page. Opening a second tab reuses the cookie but gives the new tab its own
  // copy of the session; whichever tab writes the cookie last wins, and the
  // other one can be left presenting a stale session id. Coarse guards like
  // this one then rejected the AI call with a bare 403 that the client could
  // not explain — the reported "HTTP 403" with the AI panel claiming to be
  // ready.
  //
  // The AI routes authenticate with the session cookie and are same-site only,
  // so they lose nothing by not requiring the marker; POST bodies are JSON,
  // which a cross-origin form cannot produce.
  if (
    request.path === "/api/ai/decide"
    || request.path === "/api/ai/chat"
    || request.path === "/api/ai/status"
  ) {
    next();
    return;
  }

  next(Object.assign(new Error("Invalid same-origin request."), { statusCode: 403 }));
});

registerApi(app);
attachSignalingBridge(server);

if (process.env.NODE_ENV === "production") {
  const staticDir = resolve("dist");
  app.use(express.static(staticDir, { index: false, maxAge: "1h" }));
  app.get("/{*path}", (_request, response) => response.sendFile(resolve(staticDir, "index.html")));
} else {
  const { createServer: createViteServer } = await import("vite");
  // The Express app is reached through the sandbox preview proxy, whose host
  // name is generated per session. Vite's dev-server host allowlist would 403
  // those requests, so the middleware instance runs without the check; it never
  // binds a port of its own.
  const vite = await createViteServer({
    server: { middlewareMode: true, allowedHosts: true },
    appType: "spa",
  });
  app.use(vite.middlewares);
}

app.use((error: unknown, _request: express.Request, response: express.Response, _next: express.NextFunction) => {
  const rawStatus = typeof error === "object" && error && "statusCode" in error && typeof error.statusCode === "number"
    ? error.statusCode
    : undefined;
  // SessionError.statusCode carries the CloudMatch protocol code (e.g. 69 =
  // SessionInQueueAbandoned), NOT an HTTP status. Passing it to
  // response.status() throws a RangeError that destroys the response into an
  // opaque non-JSON 500, hiding the mapped human-readable error from the
  // visitor. Only genuine HTTP statuses pass through; upstream protocol codes
  // become 502 with the code exposed in the body.
  const isHttpStatus = rawStatus !== undefined
    && Number.isInteger(rawStatus)
    && rawStatus >= 400
    && rawStatus <= 599;
  const status = isHttpStatus ? (rawStatus as number) : 502;
  const message = error instanceof Error ? error.message : "Unexpected server error.";
  const upstreamCode = !isHttpStatus && rawStatus !== undefined ? rawStatus : undefined;
  if (status >= 500) console.error("[Server]", error);
  response.status(status).json(
    upstreamCode === undefined ? { error: message } : { error: message, upstreamCode },
  );
});

// Process-level safety net. A stray unhandled rejection would otherwise
// terminate Node (v22 default), killing the instance mid-request and showing
// visitors a non-JSON proxy 500. Log loudly and stay up; Render restarts are
// reserved for genuinely unrecoverable states.
process.on("unhandledRejection", (reason) => {
  console.error("[Server] Unhandled promise rejection (process kept alive):", reason);
});
process.on("uncaughtException", (error) => {
  console.error("[Server] Uncaught exception (process kept alive):", error);
});

await cacheManager.initialize();
server.listen(port, "0.0.0.0", () => {
  console.log(`OpenNOW Web is running at http://localhost:${port}`);
});

// Optional idle-sleep countermeasure for Render's free plan (KEEP_ALIVE=true).
startKeepAlive(resolveKeepAliveConfig());
