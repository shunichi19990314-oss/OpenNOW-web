import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { WEB_DEFAULT_SETTINGS } from "../webDefaults";

/**
 * The web client must not offer a control it cannot honour.
 *
 * These were all reachable in the browser build and every one of them was a
 * dead end: the store-linking page listed accounts it could never load and all
 * three of its actions threw, the update page polled an updater that is always
 * "disabled", the thanks page had no community data to show, the sidebar's
 * "show in folder" button called a no-op, the community-proxy chip threw, and
 * the Discord presence switch wrote to a bridge method that did nothing.
 */
const bridgeSource = readFileSync(
  fileURLToPath(new URL("../api.ts", import.meta.url)),
  "utf8",
);

const REMOVED_BRIDGE_METHODS = [
  "fetchGameAccountConnections",
  "linkGameAccount",
  "unlinkGameAccount",
  "resyncGameAccount",
  "getUpdaterState",
  "checkForUpdates",
  "downloadUpdate",
  "installUpdateAndRestart",
  "getThanksData",
  "provisionZortosCommunityProxy",
  "showMediaInFolder",
  "showRecordingInFolder",
  "setDiscordActivity",
  "clearDiscordActivity",
  "getPendingDirectLaunchRequest",
  "onDirectLaunchRequest",
  "selectNativeStreamerExecutable",
  "onTriggerScreenshot",
  "onExternalEscape",
  "onUpdaterStateChanged",
  "onToggleFullscreen",
  "onExitFullscreen",
];

const settingsSource = readFileSync(
  fileURLToPath(new URL("../../shared/gfn/settings.ts", import.meta.url)),
  "utf8",
);

const REMOVED_SETTINGS_KEYS = [
  "discordRichPresence",
  "autoCheckForUpdates",
  "updateChannel",
  "lastSeenReleaseHighlightsVersion",
];

describe("web bridge only exposes what the browser can do", () => {
  it("no longer stubs the desktop-only methods", () => {
    for (const method of REMOVED_BRIDGE_METHODS) {
      expect(bridgeSource, method).not.toContain(`${method}:`);
    }
  });

  it("drops the preferences that only fed a removed feature", () => {
    for (const key of REMOVED_SETTINGS_KEYS) {
      expect(key in WEB_DEFAULT_SETTINGS, key).toBe(false);
      expect(settingsSource, key).not.toContain(`${key}:`);
    }
  });
});
