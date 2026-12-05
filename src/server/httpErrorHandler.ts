import type { NextFunction, Request, Response } from "express";

/**
 * The app's single Express error handler.
 *
 * Kept in its own module (rather than inline at the bottom of `index.ts`) so
 * the two branches below can be exercised without booting the whole server —
 * `index.ts` reads env, opens the data directory and listens on a port.
 */

function resolveStatus(error: unknown): {
  status: number;
  upstreamCode: number | undefined;
} {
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
  return {
    status: isHttpStatus ? (rawStatus as number) : 502,
    upstreamCode: !isHttpStatus && rawStatus !== undefined ? rawStatus : undefined,
  };
}

export function apiErrorHandler(
  error: unknown,
  _request: Request,
  response: Response,
  _next: NextFunction,
): void {
  const { status, upstreamCode } = resolveStatus(error);
  const message = error instanceof Error ? error.message : "Unexpected server error.";
  if (status >= 500) console.error("[Server]", error);

  // Headers already sent: there is no status line or header left to write, and
  // calling `response.status()` here throws ERR_HTTP_HEADERS_SENT a second time
  // — Express then destroys the socket mid-body, so the caller sees a truncated
  // success instead of any error at all. This is reachable from the streaming
  // routes (a speedtest response that failed after the first chunk) and from
  // any handler whose write path throws after the flush. Ending the body is the
  // best that is still possible; the log is what reports it.
  if (response.headersSent) {
    console.error("[Server] Error after the response started; ending the body:", message);
    if (!response.writableEnded) response.end();
    return;
  }

  response.status(status).json(
    upstreamCode === undefined ? { error: message } : { error: message, upstreamCode },
  );
}
