import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

/**
 * Capture permissions and persistence.
 *
 * Recording is a browser-sandboxed capability: the response headers have to
 * allow it, and the finished clip has to outlive the page that made it. Both
 * are easy to regress silently because neither shows up in a unit test of the
 * recorder itself.
 */

const server = readFileSync(fileURLToPath(new URL("./index.ts", import.meta.url)), "utf8");
const api = readFileSync(fileURLToPath(new URL("../client/api.ts", import.meta.url)), "utf8");

describe("capture permissions", () => {
  const policy = /Permissions-Policy",\s*([\s\S]*?)\);/.exec(server)?.[1]?.replace(/\s+/g, " ") ?? "";

  it("names display-capture explicitly", () => {
    // A header that lists directives but omits `display-capture` relies on the
    // browser's default allowlist; naming it keeps screen capture permitted on
    // every browser that reads the header strictly.
    expect(policy).toContain("display-capture=(self)");
  });

  it("keeps the microphone allowed, since recordings mix it in", () => {
    expect(policy).toContain("microphone=(self)");
  });

  it("does not grant capture to embedded frames", () => {
    // Nothing in the app frames another origin, and `self` alone is the
    // narrowest thing that still works.
    expect(policy).not.toMatch(/display-capture=\*/);
    expect(policy).not.toMatch(/microphone=\*/);
  });
});

describe("capture persistence", () => {
  it("stores finished clips in IndexedDB rather than only in memory", () => {
    // The blob used to be reachable only through a createObjectURL handle on a
    // module-level array, so a reload silently dropped every clip.
    expect(api).toContain("indexedDB.open");
    expect(api).toContain("RECORDING_STORE");
    expect(api).toContain("putCapture(RECORDING_STORE");
  });

  it("restores the list before reporting it", () => {
    expect(api).toMatch(/listRecordings:\s*async \(\) => \{ await restoreCaptures\(\);/);
    expect(api).toMatch(/listScreenshots:\s*async \(\) => \{ await restoreCaptures\(\);/);
  });

  it("survives a browser without IndexedDB", () => {
    // Private-mode browsers reject the open; captures then stay session-only
    // instead of breaking the page.
    expect(api).toContain('typeof indexedDB === "undefined"');
    expect(api).toContain("request.onerror = () => resolve(null)");
  });

  it("picks the file extension from the encoded container", () => {
    // An MP4 that is named .webm is a file the OS will not play.
    expect(api).toContain('pending.mimeType.includes("mp4") ? "mp4" : "webm"');
  });

  it("removes the stored copy when a capture is deleted", () => {
    expect(api).toMatch(/deleteRecording:[\s\S]*deleteCapture\(RECORDING_STORE/);
    expect(api).toMatch(/deleteScreenshot:[\s\S]*deleteCapture\(SCREENSHOT_STORE/);
  });

  it("refuses to hand back an empty clip as a successful recording", () => {
    // A recorder that never flushed leaves zero chunks; the old code produced a
    // 0-byte file that looked like success.
    expect(api).toContain("録画データが空です。");
  });
});
