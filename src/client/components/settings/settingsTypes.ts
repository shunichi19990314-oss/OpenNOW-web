import type { JSX } from "react";

export type SettingsNavItem = {
  id: SettingsSectionId;
  label: string;
  icon: JSX.Element;
};

export type SettingsNavGroup = {
  label: string;
  items: SettingsNavItem[];
};

export type StorageResetState = "idle" | "resetting" | "success" | "error";

export type SettingsSectionId =
  | "account"
  | "subscription"
  | "recording"
  | "console"
  | "stream"
  | "game"
  | "audio"
  | "input"
  | "interface"
  | "ai"
  | "about";
export type SettingsSearchScopeId =
  | "account-storage"
  | "subscription"
  | "recording"
  | "console"
  | "stream-region"
  | "stream-video"
  | "stream-codec-diagnostics"
  | "game"
  | "audio"
  | "input"
  | "interface"
  | "ai"
  | "about";

export const SETTINGS_SCOPE_SEARCH_TERMS: Record<SettingsSearchScopeId, readonly string[]> = {
  "account-storage": [
    "account",
    "subscription",
    "storage",
    "persistent storage",
    "cloud storage",
    "install to play",
    "reset storage",
    "storage reset",
    "region",
    "data",
    "games",
    "downloads",
    "available",
    "used",
  ],
  console: [
    "console",
    "console mode",
    "tv",
    "big picture",
    "gamepad",
    "controller",
    "shell",
    "startup",
  ],
  recording: [
    "recording",
    "record",
    "clip",
    "replay",
    "capture",
    "captures",
    "screenshot",
    "screenshots",
    "bitrate",
  ],
  subscription: [
    "subscription",
    "membership",
    "plan",
    "tier",
    "entitlements",
    "hours",
    "ultimate",
    "priority",
    "unlimited",
  ],
  "stream-region": [
    "stream",
    "region",
    "notification",
    "queue notification",
    "sound",
    "chime",
    "auto quality",
    "bitrate",
    "latency",
    "ping",
    "server",
    "route",
    "auto best",
    "proxy",
    "vpn",
    "queue",
    "session",
    "sponsor",
    "github sponsor",
    "supporter",
  ],
  "stream-video": [
    "stream",
    "video",
    "adaptive bitrate",
    "quality",
    "codec",
    "fps",
    "resolution",
    "bitrate",
    "aspect ratio",
    "l4s",
    "cloud gsync",
    "gsync",
    "console mode",
    "tv mode",
    "big picture",
    "gamepad friendly",
    "video acceleration",
    "filters",
    "shader",
    "shaders",
    "sharpen",
    "sharpening",
    "saturation",
    "contrast",
    "brightness",
    "vibrance",
    "film grain",
    "post processing",
    "session proxy",
    "community proxy",
    "zortos",
  ],
  "stream-codec-diagnostics": [
    "stream",
    "codec diagnostics",
    "diagnostics",
    "decode",
    "encode",
    "gpu",
    "cpu",
    "test codecs",
  ],
  game: ["game", "language", "keyboard layout", "store", "launch", "graphics settings", "in-game settings", "persistence", "hide unplayable", "not owned", "membership tier"],
  audio: ["audio", "microphone", "mic", "push to talk", "voice activity"],
  input: [
    "interaction mode",
    "operating mode",
    "tablet mode",
    "tablet",
    "tablet pc",
    "hybrid",
    "touch mode",
    "touch laptop",
    "touch gamepad",
    "virtual controller",
    "touchscreen",
    "on-screen controls",
    "input",
    "mouse",
    "keyboard layout",
    "shortcut",
    "hotkey",
    "keybind",
    "controls",
    "controller",
    "gamepad",
    "gyro",
    "gyroscope",
    "steam",
    "steam controller",
    "xbox",
    "compatibility",
    "gamecontroller",
    "hid",
    "macos",
    "motion controls",
    "anti afk",
    "pointer lock",
    "native cursor",
    "cursor overlay",
    "server cursor",
    "server-side cursor",
    "recording",
    "screenshot",
  ],
  interface: [
    "interface",
    "ui",
    "language",
    "locale",
    "translation",
    "app language",
    "accent color",
    "theme color",
    "overlay",
    "library",
    "fullscreen",
    "poster",
    "session timer",
    "session time left",
    "session countdown",
    "free tier time",
    "priority time",
    "ultimate time",
    "counter",
    "controller",
    "gamepad",
    "big picture",
  ],
  ai: [
    "ai",
    "ai player",
    "auto play",
    "自動プレイ",
    "aiプレイヤー",
    "numes",
    "api key",
    "model",
  ],
  about: [
    "about",
    "what's new",
    "release notes",
    "logs",
    "cache",
    "export",
    "delete",
    "diagnostics",
    "report",
    "redacted",
  ],
};

/**
 * Translated headings for each search scope.
 *
 * The English term lists above are what the desktop build's search knows; a
 * Japanese visitor types 「通信」「マイク」「テーマ」, which never appear there.
 * Searching the rendered section titles as well makes the search work in the
 * language the UI is actually in.
 */
/**
 * Settings rows whose label is matched on its own while searching. Matching a
 * whole section is coarse: 「隠す」 has to be able to point at the exact switch,
 * not just at the Game section that contains it.
 */
export const SEARCHABLE_SETTING_ROW_KEYS: readonly string[] = [
  // Stream
  "settings.region.title",
  "settings.queueNotifications",
  "settings.connectionTest.title",
  "settings.video.resolution",
  "settings.video.fps",
  "settings.video.codec",
  "settings.video.colorDepth",
  "settings.video.maxBitrate",
  "settings.adaptiveBitrate",
  "settings.video.sessionProxy",
  "settings.video.experimentalL4SRequest",
  "settings.video.cloudGsync",
  "settings.videoFilters.title",
  // Game
  "settings.game.language",
  "settings.game.hideUnplayable",
  "settings.game.persistInGameSettings",
  // Audio
  "settings.audio.microphone",
  "settings.audio.microphoneDevice",
  // Recording
  "settings.video.recordingBitrate",
  "settings.recording.screenshotShortcut",
  "settings.recording.recordingShortcut",
  "settings.recording.openCaptures",
  // Input
  "settings.input.clipboardPaste",
  "settings.input.interactionMode",
  "settings.input.touchGamepad",
  "settings.input.nativeCursorOverlay",
  "settings.game.keyboardLayout",
  "settings.input.mouseSensitivity",
  "settings.input.mouseAccelerator",
  "settings.input.shortcuts",
  // Interface
  "settings.interface.appLanguage",
  "settings.interface.theme",
  "settings.interface.translucentUI",
  "settings.interface.themePack",
  "settings.interface.accentOverride",
  "settings.interface.accentColor",
  "settings.interface.posterSize",
  "settings.interface.hideStreamOverlayButtons",
  "settings.interface.showStatsOnStreamLaunch",
  "settings.interface.hideServerSelector",
  "settings.interface.showAntiAfkIndicator",
  "settings.interface.autoFullScreen",
  "settings.interface.escapeExitsFullscreen",
  "settings.interface.showSessionTimeRemainingInStatsOverlay",
  "settings.interface.sessionElapsedCounter",
  "settings.interface.sessionTimerReappear",
  "settings.interface.sessionTimerVisibleTime",
  // Console
  "settings.console.shellMode",
  "settings.console.startInConsole",
];

export const SETTINGS_SCOPE_LABEL_KEYS: Record<SettingsSearchScopeId, readonly string[]> = {
  "account-storage": ["settings.sections.account", "settings.persistentStorage.title", "settings.region.title"],
  "stream-region": ["settings.sections.stream", "settings.region.title", "settings.queueNotifications"],
  "stream-video": ["settings.sections.stream", "settings.video.title", "settings.videoFilters.title", "settings.video.resolution", "settings.video.colorDepth", "settings.adaptiveBitrate", "settings.video.cloudGsync"],
  "stream-codec-diagnostics": ["settings.sections.stream", "settings.codecDiagnostics.title"],
  game: ["settings.sections.game", "settings.game.title"],
  audio: ["settings.sections.audio", "settings.audio.microphone"],
  input: ["settings.sections.input"],
  interface: ["settings.sections.interface", "settings.interface.appearance", "settings.interface.streamDisplay", "settings.interface.sessionTimer", "settings.interface.theme", "settings.interface.themePack", "settings.interface.accentColor"],
  ai: ["settings.sections.ai"],
  console: ["settings.sections.console", "settings.console.title"],
  recording: ["settings.sections.recording", "settings.recording.title"],
  subscription: ["settings.sections.subscription", "settings.subscription.title"],
  about: ["settings.sections.about"],
};
