import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, JSX } from "react";
import { createPortal } from "react-dom";
import { AnimatePresence, m } from "motion/react";

import type {
  ActiveSessionInfo,
  AuthSession,
  ExistingSessionStrategy,
  GameInfo,
  LoginProvider,
  MainToRendererSignalingEvent,
  NativeStreamerShortcutAction,
  ReleaseHighlightsPayload,
  SessionInfo,
  SessionStopRequest,
  Settings,
  SubscriptionInfo,
  SignalingConnectRequest,
  StreamSettings,
  StreamRegion,
  PrintedWasteQueueData,
  VideoCodec,
  VideoShaderSettings,
} from "@shared/gfn";
import {
  buildNativeStreamerSessionContext,
  DEFAULT_KEYBOARD_LAYOUT,
  DEFAULT_VIDEO_SHADER_SETTINGS,
  getDefaultStreamPreferences,
  isSessionAdsRequired,
  resolveEntitledStreamProfile,
  SAFE_FALLBACK_STREAM_PROFILE,
} from "@shared/gfn";
import { GfnWebRtcClient, type VirtualGamepadFrame } from "./platforms/gfn/webrtcClient";
import { formatShortcutForDisplay, isShortcutMatch, normalizeShortcut } from "./shortcuts";
import { isCommandPaletteShortcut } from "./lib/commandPaletteShortcut";
import type { CommandPaletteEntry } from "./lib/commandPalette";
import { dispatchStreamShortcutAction } from "./streamShortcutActions";
import { useElapsedSeconds } from "./utils/useElapsedSeconds";
import { useAuthSession } from "./hooks/useAuthSession";
import { useCatalogData } from "./hooks/useCatalogData";
import {
  ICE_DISCONNECTED_RECOVERY_GRACE_MS,
  RECOVERABLE_STREAM_STATUSES,
  SIGNALING_RECOVERY_ATTEMPT_DELAYS_MS,
  SIGNALING_RECOVERY_STABLE_RESET_DELAY_MS,
  SIGNALING_REMOTE_ICE_GRACE_MS,
  isExpectedNativeSessionClose,
  readStreamClipboardText,
  sendStreamClipboardPaste,
  sleep,
  type SignalingRecoveryState,
} from "./hooks/useStreamSession";
import { useQueueAdRuntime } from "./hooks/useQueueAdRuntime";
import { usePlaytime } from "./utils/usePlaytime";
import {
  addGameToCollection,
  createCollection as createCollectionEntry,
  deleteCollection as deleteCollectionEntry,
  loadCollections,
  removeGameFromCollection,
  renameCollection as renameCollectionEntry,
  saveCollections,
  type GameCollection,
} from "./lib/collections";
import { toggleHiddenGameId } from "./lib/hiddenGames";
import { createStreamDiagnosticsStore, useStreamDiagnosticsSelector } from "./utils/streamDiagnosticsStore";
import type {
  LaunchErrorState,
  LocalSessionTimerWarningState,
  StreamLoadingStatus,
  StreamStatus,
  StreamWarningState,
} from "./lib/appTypes";
import { loadStoredCodecResults, saveStoredCodecResults, testCodecSupport, type CodecTestResult } from "./lib/codecDiagnostics";
import { clampBitrateForConnection, readNavigatorConnection } from "./lib/connectionBitrate";
import { ensureNotificationPermission, notifyQueueFailed, notifyStreamReady } from "./lib/queueNotifier";
import { DEVICE_STREAM_DEFAULTS, WEB_DEFAULT_SETTINGS, fitResolutionToDisplay, getAutomaticMaxBitrateMbps } from "./webDefaults";
import {
  detectInteractionModeFromEnvironment,
  detectTouchScreenFromEnvironment,
  resolveInteractionCapabilities,
  resolveInteractionMode,
} from "./lib/touchDevices";
import {
  defaultVariantId,
  findSessionContextForAppId,
  getSelectedVariant,
  isNumericId,
  matchesGameSearch,
  mergeVariantSelections,
  parseNumericId,
  sortLibraryGames,
} from "./lib/gameCatalog";
import { chooseAccountLinked, getEpicOwnershipLaunchError, resolveInstallToPlayStorageRegionUrl } from "./lib/launchOwnership";
import { hasAnyEligiblePrintedWasteZone, isAllianceStreamingBaseUrl } from "./lib/printedWaste";
import {
  mergePolledSessionState,
  normalizeMembershipTier,
  shouldUseQueueAdPolling,
} from "./lib/queueAds";
import { clearRuntimeSnapshot, loadRuntimeSnapshot, saveRuntimeSnapshot, type RuntimeSnapshot } from "./lib/runtimeSnapshot";
import { getEnabledSessionProxyUrl } from "./lib/sessionProxy";

function resolveCodecPreference(
  preference: Settings["codec"],
  colorQuality: Settings["colorQuality"],
  results: CodecTestResult[] | null,
): VideoCodec {
  if (preference !== "AUTO") return preference;
  if (!results) return colorQuality === "8bit_420" ? "H264" : "H265";
  const preferred = colorQuality === "8bit_420" ? ["AV1", "H265", "H264"] : ["AV1", "H265"];
  for (const candidate of preferred) {
    const result = results?.find((entry) => entry.codec === candidate);
    if (result?.decodeSupported || candidate === "H264") return candidate as VideoCodec;
  }
  return "H264";
}
import {
  getSessionLimitSecondsForTier,
  getLocalSessionTimerWarning,
  hasCrossedWarningThreshold,
  shouldShowFreeTierSessionWarnings,
  warningMessage,
  warningTone,
} from "./lib/sessionWarnings";
import {
  isSessionInQueue,
  isSessionReadyForConnect,
  isStreamVideoReady,
  streamStatusToLoadingStage,
  toLaunchErrorState,
  toLoadingStatus,
} from "./lib/sessionState";
import {
  enqueuePendingSessionRelease,
  flushPendingReleases,
  loadPendingSessionReleases,
  savePendingSessionReleases,
  type PendingSessionRelease,
} from "./lib/pendingSessionReleases";
import { defaultDiagnostics, mergeNativeStreamStats } from "./lib/streamDiagnostics";
import { applyTheme, applyThemePack, applyTranslucentUI, getThemePack } from "./lib/uiCustomization";
import {
  buildGameAccessMap,
  isGameLockedForAccount,
  resolveGameAccess,
} from "./lib/gameAccess";
import { useTranslation } from "./i18n";

// UI Components
import { LoginScreen } from "./components/LoginScreen";
import { AppHeaderSearch } from "./components/AppHeaderSearch";
import { AppRail } from "./components/AppRail";
import { ShortcutsOverlay, type ShortcutRow } from "./components/ShortcutsOverlay";
import { MediaPage } from "./components/MediaPage";
import { FriendsPage } from "./components/FriendsPage";
import { WifiDiagnosticsPage } from "./components/WifiDiagnosticsPage";
import type { SettingsSectionId } from "./components/settings/settingsTypes";
import { CollectionDialog, type CollectionDialogMode } from "./components/CollectionDialog";
import { GameDetailsModal } from "./components/GameDetailsModal";
import {
  GameContextMenu,
  type GameContextMenuState,
} from "./components/GameContextMenu";
import { Navbar } from "./components/Navbar";
import { HomePage } from "./components/HomePage";
import { LibraryPage } from "./components/LibraryPage";
import { PageErrorBoundary } from "./components/PageErrorBoundary";
import { SettingsPage } from "./components/SettingsPage";
import { SettingsModalHost } from "./components/SettingsModalHost";
import { StreamLoading } from "./components/StreamLoading";
import { StreamView } from "./components/StreamView";
import { AiPlayerPanel } from "./components/AiPlayerPanel";
import { AI_PLAYER_ACTION_NAMES } from "./lib/aiPlayerActions";
import { captureFrameFromVideo } from "./lib/aiPlayerCapture";
import { QueueServerSelectModal } from "./components/QueueServerSelectModal";
import { CommandPalette } from "./components/CommandPalette";
import { arrowKeyOf, isTypingTarget, nextGridIndex, readGridColumns } from "./lib/dialogKeys";
import { ReleaseHighlightsModal } from "./components/ReleaseHighlightsModal";
import { overlayMotion, pageTransition, standardEase } from "./components/MotionProvider";
import { LazyShaderAtmosphere } from "./components/LazyShaderAtmosphere";

const DEFAULT_STREAM_PREFERENCES = getDefaultStreamPreferences();

type AppStyle = CSSProperties & {
  "--game-poster-scale"?: string;
};

function getAppStyle(posterSizeScale: number): AppStyle {
  return {
    "--game-poster-scale": String(posterSizeScale),
  };
}

function isNvidiaProvider(provider: LoginProvider | null | undefined): boolean {
  return (provider?.code ?? "").trim().toUpperCase() === "NVIDIA";
}

const SESSION_READY_POLL_INTERVAL_MS = 2000;
// Ad-supported (free-tier) queue polling. Was 30 s, which left the queue
// position visibly frozen for most of a typical queue; 5 s keeps position and
// ad-state fresh while still being lighter than the 2 s standard cadence.
const SESSION_AD_POLL_INTERVAL_MS = 5000;
const PLAYTIME_RESYNC_INTERVAL_MS = 5 * 60 * 1000;
const FREE_TIER_30_MIN_WARNING_SECONDS = 30 * 60;
const FREE_TIER_15_MIN_WARNING_SECONDS = 15 * 60;
const FREE_TIER_FINAL_MINUTE_WARNING_SECONDS = 60;
const STREAM_WARNING_VISIBILITY_MS = 15 * 1000;

type AppPage = "home" | "library" | "captures" | "friends" | "wifi" | "settings";
type ExitPromptState = { open: boolean; gameTitle: string };

const isMac = navigator.platform.toLowerCase().includes("mac");

const DEFAULT_SHORTCUTS = {
  shortcutToggleStats: "F3",
  shortcutTogglePointerLock: "F8",
  shortcutToggleFullscreen: "F10",
  shortcutStopStream: "Ctrl+Shift+Q",
  shortcutToggleAntiAfk: "Ctrl+Shift+K",
  shortcutToggleMicrophone: "Ctrl+Shift+M",
  shortcutScreenshot: "F11",
  shortcutToggleRecording: "F12",
} as const;

export function App(): JSX.Element {
  const { locale, t } = useTranslation();

  // Navigation / settings / stream state below; auth + catalog come from hooks after deps are ready.

  // Navigation
  const [currentPage, setCurrentPage] = useState<AppPage>("home");
  const [pageBeforeSettings, setPageBeforeSettings] = useState<AppPage>("home");
  const [settingsMounted, setSettingsMounted] = useState(false);
  // Ctrl/⌘+K command palette
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  // The palette can also be summoned mid-stream. The in-game keyboard handler
  // forwards every key to the remote rig, so streaming input is paused while
  // the palette is open and restored to its previous state on close.
  const streamInputPausedForPaletteRef = useRef<{ wasPaused: boolean } | null>(null);
  const [sessionFullscreen, setSessionFullscreenState] = useState(false);

  // Settings State
  const [settings, setSettings] = useState<Settings>({
    resolution: DEVICE_STREAM_DEFAULTS.resolution,
    aspectRatio: "16:9",
    posterSizeScale: 1.05,
    fps: 60,
    // Device-adaptive default (webDefaults.chooseStreamDefaultsForDevice);
    // launch-time clamping (connectionBitrate) adapts further on slow links.
    maxBitrateMbps: DEVICE_STREAM_DEFAULTS.maxBitrateMbps,
    recordingBitrateMbps: null,
    streamClientMode: "web",
    nativeStreamerBackend: "gstreamer",
    nativeVideoBackend: "auto",
    nativeStreamerExecutablePath: "",
    nativeCloudGsyncMode: "auto",
    nativeD3dFullscreenMode: "auto",
    nativeExternalRenderer: false,
    transportMode: "webrtc",
    showNativeStreamerStats: false,
    codec: DEFAULT_STREAM_PREFERENCES.codec,
    decoderPreference: "auto",
    encoderPreference: "auto",
    colorQuality: DEFAULT_STREAM_PREFERENCES.colorQuality,
    region: "",
    sessionProxyEnabled: false,
    sessionProxyUrl: "",
    clipboardPaste: false,
    enableGyroscopeControls: false,
    steamControllerCompatibilityMode: false,
    nativeCursorOverlay: true,
    mouseSensitivity: 1,
    mouseAcceleration: 1,
    shortcutToggleStats: DEFAULT_SHORTCUTS.shortcutToggleStats,
    shortcutTogglePointerLock: DEFAULT_SHORTCUTS.shortcutTogglePointerLock,
    shortcutToggleFullscreen: DEFAULT_SHORTCUTS.shortcutToggleFullscreen,
    shortcutStopStream: DEFAULT_SHORTCUTS.shortcutStopStream,
    shortcutToggleAntiAfk: DEFAULT_SHORTCUTS.shortcutToggleAntiAfk,
    shortcutToggleMicrophone: DEFAULT_SHORTCUTS.shortcutToggleMicrophone,
    shortcutScreenshot: DEFAULT_SHORTCUTS.shortcutScreenshot,
    shortcutToggleRecording: DEFAULT_SHORTCUTS.shortcutToggleRecording,
    microphoneMode: "disabled",
    microphoneDeviceId: "",
    hideStreamButtons: false,
    showAntiAfkIndicator: true,
    showStatsOnLaunch: false,
    hideServerSelector: false,
    appAccentColor: "green",
    themePack: "nocturne",
    themeAccentOverride: false,
    appTheme: "auto",
    translucentUI: false,
    controllerMode: false,
    launchInConsoleMode: false,
    autoFullScreen: false,
    favoriteGameIds: [],
    hiddenGameIds: [],
    hideUnplayableGames: false,
    sessionCounterEnabled: false,
    showSessionTimeRemainingInStatsOverlay: false,
    sessionClockShowEveryMinutes: 60,
    sessionClockShowDurationSeconds: 30,
    windowWidth: 1400,
    windowHeight: 900,
    keyboardLayout: DEFAULT_KEYBOARD_LAYOUT,
    gameLanguage: "en_US",
    enablePersistingInGameSettings: false,
    enableL4S: false,
    enableCloudGsync: false,
    queueNotifications: true,
    adaptiveBitrate: true,
    touchGamepadEnabled: false,
    // Resolved against the device on first load (`readSettings`); `desktop` is
    // the default for everything that cannot report a touchscreen.
    interactionMode: "desktop",
    videoShader: { ...DEFAULT_VIDEO_SHADER_SETTINGS },
  });
  const [settingsLoaded, setSettingsLoaded] = useState(false);
  const [releaseHighlightsPayload, setReleaseHighlightsPayload] = useState<ReleaseHighlightsPayload | null>(null);
  const activeSessionProxyUrl = useMemo(
    () => getEnabledSessionProxyUrl(settings),
    [settings.sessionProxyEnabled, settings.sessionProxyUrl],
  );
  const [codecResults, setCodecResults] = useState<CodecTestResult[] | null>(() => loadStoredCodecResults());
  const [codecTesting, setCodecTesting] = useState(false);
  const diagnosticsStoreRef = useRef<ReturnType<typeof createStreamDiagnosticsStore> | null>(null);
  const diagnosticsStore =
    diagnosticsStoreRef.current ?? (diagnosticsStoreRef.current = createStreamDiagnosticsStore(defaultDiagnostics()));
  const diagnosticsVideoReady = useStreamDiagnosticsSelector(
    diagnosticsStore,
    (stats) => stats.nativeRendererActive || stats.framesDecoded > 0,
  );

  // Stream State
  const [session, setSession] = useState<SessionInfo | null>(null);
  const [streamStatus, setStreamStatus] = useState<StreamStatus>("idle");
  const [showStatsOverlay, setShowStatsOverlay] = useState(false);
  const [antiAfkEnabled, setAntiAfkEnabled] = useState(false);
  const [antiAfkAckNonce, setAntiAfkAckNonce] = useState(0);
  const [nativeInputCaptureActive, setNativeInputCaptureActive] = useState(false);
  const [nativeInputBridgeReady, setNativeInputBridgeReady] = useState(false);
  const [exitPrompt, setExitPrompt] = useState<ExitPromptState>({ open: false, gameTitle: t("app.labels.game") });
  const [streamingGame, setStreamingGame] = useState<GameInfo | null>(null);
  // Queue notifications: remember whether the current launch actually waited
  // in queue, so instant starts do not chime, and notify each launchError once.
  const wasQueuedRef = useRef(false);
  const notifiedLaunchErrorRef = useRef<LaunchErrorState | null>(null);
  const [streamingStore, setStreamingStore] = useState<string | null>(null);
  const [queuePosition, setQueuePosition] = useState<number | undefined>();
  const [navbarActiveSession, setNavbarActiveSession] = useState<ActiveSessionInfo | null>(null);
  const [isResumingNavbarSession, setIsResumingNavbarSession] = useState(false);
  const [isTerminatingNavbarSession, setIsTerminatingNavbarSession] = useState(false);
  const [launchError, setLaunchError] = useState<LaunchErrorState | null>(null);
  const [settingsFocusSection, setSettingsFocusSection] = useState<SettingsSectionId | undefined>();
  const [queueModalGame, setQueueModalGame] = useState<GameInfo | null>(null);
  const [queueModalData, setQueueModalData] = useState<PrintedWasteQueueData | null>(null);
  const [sessionStartedAtMs, setSessionStartedAtMs] = useState<number | null>(null);
  const [remoteStreamWarning, setRemoteStreamWarning] = useState<StreamWarningState | null>(null);
  const [localSessionTimerWarning, setLocalSessionTimerWarning] = useState<LocalSessionTimerWarningState | null>(null);
  const previousFreeTierRemainingSecondsRef = useRef<number | null>(null);

  const { playtime, startSession: startPlaytimeSession, endSession: endPlaytimeSession } = usePlaytime();

  // User collections (desktop Library feature). Stored locally because the web
  // client has no collection endpoint; see lib/collections.ts.
  const [collections, setCollections] = useState<GameCollection[]>(() => loadCollections());
  const [collectionDialog, setCollectionDialog] = useState<{
    mode: CollectionDialogMode;
    collection?: GameCollection;
    /** Game to drop into a freshly created collection. */
    gameId?: string;
  } | null>(null);
  const [gameMenu, setGameMenu] = useState<GameContextMenuState | null>(null);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [detailsRequestGame, setDetailsRequestGame] = useState<GameInfo | null>(null);
  /** Selected collection in the library; null = "All games". */
  const [activeCollectionId, setActiveCollectionId] = useState<string | null>(null);

  useEffect(() => {
    saveCollections(collections);
  }, [collections]);
  const sessionElapsedSeconds = useElapsedSeconds(sessionStartedAtMs, streamStatus === "streaming");
  const isStreaming = streamStatus === "streaming";
  // freeTier/session-limit derived state is computed after auth/catalog hooks


  const codecTestPromiseRef = useRef<Promise<CodecTestResult[] | null> | null>(null);
  const codecStartupTestAttemptedRef = useRef(false);
  const navbarSessionActionInFlightRef = useRef<"resume" | "terminate" | null>(null);
  const nativeStreamingRef = useRef(false);
  const handleStreamShortcutActionRef = useRef<((action: NativeStreamerShortcutAction) => void) | null>(null);
  const streamingGameRef = useRef<GameInfo | null>(null);

  useEffect(() => {
    streamingGameRef.current = streamingGame;
  }, [streamingGame]);

  const resetStatsOverlayToPreference = useCallback((): void => {
    setShowStatsOverlay(settings.showStatsOnLaunch);
  }, [settings.showStatsOnLaunch]);

  const runCodecTest = useCallback(async (): Promise<void> => {
    if (codecTestPromiseRef.current) {
      await codecTestPromiseRef.current;
      return;
    }

    const testPromise = (async (): Promise<CodecTestResult[] | null> => {
      setCodecTesting(true);
      try {
        const results = await testCodecSupport();
        setCodecResults(results);
        saveStoredCodecResults(results);
        return results;
      } catch (error) {
        console.error("Codec test failed:", error);
        return null;
      } finally {
        setCodecTesting(false);
        codecTestPromiseRef.current = null;
      }
    })();

    codecTestPromiseRef.current = testPromise;
    await testPromise;
  }, []);

  const [streamVolume, setStreamVolume] = useState(1);
  const [streamMicLevel, setStreamMicLevel] = useState(1);
  // Refs
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [videoElementHasFrame, setVideoElementHasFrame] = useState(false);
  const [streamRevealComplete, setStreamRevealComplete] = useState(false);
  const clientRef = useRef<GfnWebRtcClient | null>(null);

  /**
   * Bridge between the AI loop (plain module) and the WebRTC client.
   *
   * Injected lazily through `clientRef` rather than captured at render time:
   * the client is created after the first signaling event, so a captured
   * reference would stay null for the whole session.
   */
  const aiPlayerSink = useMemo(() => ({
    send: (state: {
      buttons: number;
      leftTrigger: number;
      rightTrigger: number;
      leftStickX: number;
      leftStickY: number;
      rightStickX: number;
      rightStickY: number;
    }): boolean => clientRef.current?.sendAiGamepadState(state) ?? false,
    /**
     * Resend the last frame roughly every 100 ms.
     *
     * The remote side drops a virtual controller when packets stop arriving,
     * which is why a physical pad gets a keepalive from the poll loop. Without
     * this the AI could press once and then be ignored for the rest of the
     * session — the reported "51 rounds, nothing happened".
     */
    keepAlive: (): void => clientRef.current?.maintainAiGamepad(),
  }), []);

  /**
   * Frame capture for the AI.
   *
   * Bound to `videoRef` at call time rather than captured, because the element
   * is mounted by StreamView and is null on the first renders. Returning null
   * (no video, tainted canvas) simply means that round runs blind.
   */
  const aiPlayerCaptureFrame = useCallback(() => {
    const video = videoRef.current;
    if (!video || video.videoWidth === 0) return null;
    return captureFrameFromVideo(video);
  }, []);

  // Touch gamepad: only offer the overlay when a finger can actually reach the
  // screen, so mouse-only desktops never pay for an unused rAF loop.
  //
  // `touchGamepadAvailable` deliberately means "a touchscreen exists", not "the
  // primary pointer is a finger": a touch-screen laptop is `pointer: fine`, and
  // gating on the stricter test made the overlay unreachable there even though
  // the user could turn it on. Turning it on is still the user's choice (or
  // the interaction mode's), so a desk-bound mouse session never sees it.
  const [touchGamepadAvailable] = useState<boolean>(() => detectTouchScreenFromEnvironment());
  // The interaction mode is resolved once and everything else reads from it:
  // the catalog's action buttons, the touch-sized targets, the on-screen
  // gamepad, the stream pointer and pointer lock. Splitting these across
  // separate switches is what produced the earlier half-configured states.
  const interactionMode = useMemo(
    () => resolveInteractionMode(settings.interactionMode, detectInteractionModeFromEnvironment()),
    [settings.interactionMode],
  );
  const interaction = useMemo(
    () => resolveInteractionCapabilities(interactionMode),
    [interactionMode],
  );

  // Painted on <html> so the stylesheet can key on it. The capability flags
  // above are what JS branches on; this only carries them into CSS, where the
  // catalog buttons and the touch-sized targets live.
  //
  // `useLayoutEffect` rather than `useEffect`: the attribute decides whether the
  // catalog buttons are visible, and running after the browser paints would show
  // one frame of hover-only cards for a mode that means them to be permanent.
  useLayoutEffect(() => {
    document.documentElement.dataset.interactionMode = interactionMode;
  }, [interactionMode]);

  const handleVirtualGamepadFrame = useCallback((frame: VirtualGamepadFrame) => {
    clientRef.current?.sendVirtualGamepadFrame(frame);
  }, []);
  const handleVirtualGamepadRelease = useCallback(() => {
    clientRef.current?.releaseVirtualGamepad();
  }, []);
  const isStreamingRef = useRef(streamStatus === "streaming");

  useEffect(() => {
    isStreamingRef.current = streamStatus === "streaming";
  }, [streamStatus]);

  useEffect(() => {
    if (streamStatus !== "streaming") {
      setVideoElementHasFrame(false);
      setStreamRevealComplete(false);
    }

    if (streamStatus === "idle") return undefined;

    const video = videoRef.current;
    if (!video) return undefined;

    const syncVideoFrame = (): void => {
      setVideoElementHasFrame(video.videoWidth > 0 && video.videoHeight > 0);
    };

    syncVideoFrame();
    video.addEventListener("loadeddata", syncVideoFrame);
    video.addEventListener("playing", syncVideoFrame);
    video.addEventListener("resize", syncVideoFrame);
    return () => {
      video.removeEventListener("loadeddata", syncVideoFrame);
      video.removeEventListener("playing", syncVideoFrame);
      video.removeEventListener("resize", syncVideoFrame);
    };
  }, [streamStatus]);

  const streamVideoReady = isStreamVideoReady(streamStatus, diagnosticsVideoReady, videoElementHasFrame);

  useEffect(() => {
    if (streamStatus === "idle" || !streamVideoReady || streamRevealComplete) return undefined;
    const timer = window.setTimeout(() => setStreamRevealComplete(true), 680);
    return () => window.clearTimeout(timer);
  }, [streamRevealComplete, streamStatus, streamVideoReady]);

  useEffect(() => {
    if (streamStatus === "streaming" && audioRef.current) {
      setStreamVolume(audioRef.current.volume);
    }
  }, [streamStatus]);
  useEffect(() => {
    if (audioRef.current) {
      audioRef.current.volume = streamVolume;
    }
    clientRef.current?.setOutputVolume(streamVolume);
  }, [streamVolume]);
  const sessionRef = useRef<SessionInfo | null>(null);
  const regionsRequestRef = useRef(0);
  const launchInFlightRef = useRef(false);
  /**
   * Session ids from a launch the visitor cancelled (or whose stop was
   * refused) that still need a DELETE, so the rig seat stops counting against
   * the account's concurrent-session limit. See lib/pendingSessionReleases.
   */
  const pendingSessionReleasesRef = useRef<PendingSessionRelease[]>(loadPendingSessionReleases());
  /** Session ids whose DELETE already succeeded — never re-enqueue those. */
  const stoppedSessionIdsRef = useRef<Set<string>>(new Set());
  /**
   * サイトのパスワードロックが有効か。有効ならアカウントメニューに
   * 「今すぐロック」を出す（共有端末でタブを閉じる代わり）。
   */
  const [siteAccessLocked, setSiteAccessLocked] = useState(false);
  const runtimeSnapshotRef = useRef<RuntimeSnapshot | null>(loadRuntimeSnapshot());
  /** Joins concurrent claim/resume calls for the same Cloud session id (single CloudMatch RESUME + signaling). */
  const claimResumePromisesRef = useRef<Map<string, Promise<void>>>(new Map());
  const launchAbortRef = useRef(false);
  const streamStatusRef = useRef<StreamStatus>(streamStatus);
  const nativeInputProtocolVersionRef = useRef<number | null>(null);
  const stableRecoveryResetTimerRef = useRef<number | null>(null);
  const remoteIceGraceTimerRef = useRef<number | null>(null);
  const remoteIceSeenForSessionRef = useRef<string | null>(null);
  const remoteIceRecoveryGenerationRef = useRef<number | null>(null);
  const awaitingRecoveryRemoteIceRef = useRef(false);
  const appUnloadingRef = useRef(false);
  const hasConfirmedRemoteIceRef = useRef(false);
  /** True once the rig delivered an SDP offer for the current launch attempt. */
  const offerReceivedForLaunchRef = useRef(false);
  const latestIceConnectionStateRef = useRef<RTCIceConnectionState>("new");
  const iceDisconnectedRecoveryTimerRef = useRef<number | null>(null);
  const pendingControlledDisconnectsRef = useRef(0);
  const signalingRecoveryRef = useRef<SignalingRecoveryState>({
    attemptCount: 0,
    inFlight: null,
    explicitShutdown: false,
    appId: null,
    generation: 0,
  });
  const exitPromptResolverRef = useRef<((confirmed: boolean) => void) | null>(null);



  type CatalogOps = {
    hydrateCatalogSnapshot: (session: AuthSession, proxyUrl?: string) => string | null;
    loadSessionRuntimeData: (session: AuthSession, options?: {
      background?: boolean;
      proxyUrl?: string;
    }) => Promise<void>;
    clearSessionCatalog: (mode: "logout" | "no-session", options?: { clearFeatured?: boolean }) => void;
    resetStorePanels: () => void;
    setVariantByGameId: (value: Record<string, string> | ((prev: Record<string, string>) => Record<string, string>)) => void;
  };
  const catalogOpsRef = useRef<CatalogOps>({
    hydrateCatalogSnapshot: () => null,
    loadSessionRuntimeData: async () => {},
    clearSessionCatalog: () => {},
    resetStorePanels: () => {},
    setVariantByGameId: (() => {}) as CatalogOps['setVariantByGameId'],
  });
  const resetLaunchRuntimeRef = useRef<(options?: { keepLaunchError?: boolean; keepStreamingContext?: boolean }) => void>(() => {});
  const refreshNavbarActiveSessionRef = useRef<(sessionOverride?: AuthSession) => Promise<void>>(async () => {});

  const onBootstrapSettings = useCallback((loadedSettings: Settings, _sessionProxyUrl: string | undefined) => {
    setSettings(loadedSettings);
    setShowStatsOverlay(loadedSettings.showStatsOnLaunch);
    setSettingsLoaded(true);
  }, []);

  const onBootstrapVariantSelections = useCallback((selections: Record<string, string>) => {
    catalogOpsRef.current.setVariantByGameId(selections);
  }, []);

  const onBootstrapRuntimeSnapshot = useCallback((snapshot: RuntimeSnapshot | null) => {
    runtimeSnapshotRef.current = snapshot;
    if (snapshot?.recoveryAppId !== null && snapshot?.recoveryAppId !== undefined) {
      signalingRecoveryRef.current.appId = snapshot.recoveryAppId;
    }
  }, []);

  const {
    authSession,
    savedAccounts,
    providers,
    providerIdpId,
    setProviderIdpId,
    isLoggingIn,
    activeLoginMode,
    loginError,
    setLoginError,
    qrLoginChallenge,
    qrRenewalsUsed,
    isInitializing,
    startupStatusMessage,
    startupRefreshNotice,
    removeAccountConfirmOpen,
    setRemoveAccountConfirmOpen,
    logoutConfirmOpen,
    setLogoutConfirmOpen,
    selectedProvider,
    handleQrLogin,
    handleCancelQrLogin,
    handleSwitchAccount,
    handleRemoveAccount,
    confirmRemoveAccount,
    handleAddAccount,
    confirmLogout,
    handleLogout,
    accountToRemoveDisplayName,
    setAccountToRemove,
  } = useAuthSession({
    t,
    loadSessionRuntimeData: (session, options) => catalogOpsRef.current.loadSessionRuntimeData(session, options),
    hydrateCatalogSnapshot: (session, proxyUrl) => catalogOpsRef.current.hydrateCatalogSnapshot(session, proxyUrl),
    clearSessionCatalog: (mode, options) => catalogOpsRef.current.clearSessionCatalog(mode, options),
    resetLaunchRuntime: (options) => resetLaunchRuntimeRef.current(options),
    refreshNavbarActiveSession: (sessionOverride) => refreshNavbarActiveSessionRef.current(sessionOverride),
    onBootstrapSettings,
    onBootstrapVariantSelections,
    onBootstrapRuntimeSnapshot,
    setCurrentPage,
    setNavbarActiveSession,
    setIsResumingNavbarSession,
  });

  const effectiveControllerModeForCatalog = settings.controllerMode;
  const effectiveStreamingBaseUrlForCatalog = settings.region.trim()
    ? settings.region
    : (selectedProvider?.streamingServiceUrl ?? "");

  const {
    games,
    featuredGames,
    isLoadingFeaturedGames,
    storePanels,
    libraryGames,
    searchQuery,
    setSearchQuery,
    selectedGameId,
    setSelectedGameId,
    variantByGameId,
    setVariantByGameId,
    isLoadingCatalog,
    catalogError,
    isLoadingLibrary,
    isLoadingStorePanels,
    catalogFilterGroups,
    catalogSortOptions,
    catalogSelectedSortId,
    setCatalogSelectedSortId,
    catalogSelectedFilterIds,
    setCatalogSelectedFilterIds,
    catalogTotalCount,
    catalogSupportedCount,
    markOwnedInFlightByVariantId,
    catalogActionNotice,
    setCatalogActionNotice,
    regions,
    setRegions,
    subscriptionInfo,
    setSubscriptionInfo,
    storePanelGames,
    allKnownGames,
    resetStorePanels,
    hydrateCatalogSnapshot,
    loadSessionRuntimeData,
    clearSessionCatalog,
    handleMarkGameOwned,
    handleSelectGameVariant,
    handleToggleCatalogFilter,
    loadSubscriptionInfo,
  } = useCatalogData({
    authSession,
    activeSessionProxyUrl,
    effectiveStreamingBaseUrl: effectiveStreamingBaseUrlForCatalog,
    currentPage,
    effectiveControllerMode: effectiveControllerModeForCatalog,
    isInitializing,
    t,
  });

  catalogOpsRef.current = {
    hydrateCatalogSnapshot,
    loadSessionRuntimeData,
    clearSessionCatalog,
    resetStorePanels,
    setVariantByGameId,
  };

  const freeTierSessionWarningsActive =
    isStreaming && sessionStartedAtMs !== null && shouldShowFreeTierSessionWarnings(subscriptionInfo);
  const sessionLimitTier = useMemo(() => {
    const subscriptionTier = normalizeMembershipTier(subscriptionInfo?.membershipTier);
    const authTier = normalizeMembershipTier(authSession?.user.membershipTier);
    return subscriptionTier ?? authTier;
  }, [authSession?.user.membershipTier, subscriptionInfo?.membershipTier]);
  const sessionLimitSeconds = getSessionLimitSecondsForTier(sessionLimitTier);
  const sessionTimeRemainingSeconds = isStreaming && sessionStartedAtMs !== null && sessionLimitSeconds !== null
    ? Math.max(0, sessionLimitSeconds - sessionElapsedSeconds)
    : null;
  const freeTierSessionRemainingSeconds = freeTierSessionWarningsActive
    ? sessionTimeRemainingSeconds
    : null;
  const visibleLocalSessionTimerWarning = useMemo(() => {
    if (localSessionTimerWarning === null || freeTierSessionRemainingSeconds === null) {
      return null;
    }

    return getLocalSessionTimerWarning(t, localSessionTimerWarning.stage, freeTierSessionRemainingSeconds);
  }, [freeTierSessionRemainingSeconds, localSessionTimerWarning, locale, t]);
  const streamWarning = useMemo(() => {
    if (visibleLocalSessionTimerWarning?.tone === "critical") {
      return visibleLocalSessionTimerWarning;
    }
    return remoteStreamWarning ?? visibleLocalSessionTimerWarning;
  }, [remoteStreamWarning, visibleLocalSessionTimerWarning]);

  const resetLaunchRuntime = useCallback((options?: {
    keepLaunchError?: boolean;
    keepStreamingContext?: boolean;
  }): void => {
    if (stableRecoveryResetTimerRef.current !== null) {
      window.clearTimeout(stableRecoveryResetTimerRef.current);
      stableRecoveryResetTimerRef.current = null;
    }
    if (remoteIceGraceTimerRef.current !== null) {
      window.clearTimeout(remoteIceGraceTimerRef.current);
      remoteIceGraceTimerRef.current = null;
    }
    if (iceDisconnectedRecoveryTimerRef.current !== null) {
      window.clearTimeout(iceDisconnectedRecoveryTimerRef.current);
      iceDisconnectedRecoveryTimerRef.current = null;
    }
    remoteIceSeenForSessionRef.current = null;
    remoteIceRecoveryGenerationRef.current = null;
    awaitingRecoveryRemoteIceRef.current = false;
    hasConfirmedRemoteIceRef.current = false;
    offerReceivedForLaunchRef.current = false;
    latestIceConnectionStateRef.current = "new";
    pendingControlledDisconnectsRef.current = 0;
    signalingRecoveryRef.current.attemptCount = 0;
    signalingRecoveryRef.current.inFlight = null;
    signalingRecoveryRef.current.appId = null;
    setSession(null);
    setStreamStatus("idle");
    setQueuePosition(undefined);
    setSessionStartedAtMs(null);
    // Clear queue-notification latches so resuming a navbar session (which
    // never queues) cannot fire the ready chime from a previous launch.
    wasQueuedRef.current = false;
    notifiedLaunchErrorRef.current = null;
    setRemoteStreamWarning(null);
    setLocalSessionTimerWarning(null);
    resetStatsOverlayToPreference();
    nativeStreamingRef.current = false;
    diagnosticsStore.set(defaultDiagnostics());

    if (!options?.keepStreamingContext) {
      setStreamingGame(null);
      setStreamingStore(null);
    }

    if (!options?.keepLaunchError) {
      setLaunchError(null);
    }

    runtimeSnapshotRef.current = null;
    clearRuntimeSnapshot();
  }, [diagnosticsStore, resetStatsOverlayToPreference]);

  resetLaunchRuntimeRef.current = resetLaunchRuntime;

  // Console shell is active when the user enabled Controller Mode.
  const effectiveControllerMode = settings.controllerMode;

  const buildCurrentStreamSettings = useCallback((subscriptionOverride?: SubscriptionInfo | null): StreamSettings => {
    const currentSubscription = subscriptionOverride === undefined ? subscriptionInfo : subscriptionOverride;
    const requestedResolution = settings.resolution === "auto" ? DEVICE_STREAM_DEFAULTS.resolution : settings.resolution;
    const entitledProfile = resolveEntitledStreamProfile(currentSubscription?.entitledResolutions ?? [], {
      // Fit the request to the active display before entitlement resolution so a
      // stale oversized setting (e.g. 1080p carried onto a 1366x768 panel) does
      // not force the rig to render/encode pixels the screen cannot show. The
      // stored preference is left untouched; this only shapes the launch request.
      resolution: fitResolutionToDisplay(requestedResolution),
      fps: settings.fps,
    });
    const streamProfile = entitledProfile ?? SAFE_FALLBACK_STREAM_PROFILE;

    return {
      resolution: streamProfile.resolution,
      fps: streamProfile.fps,
      // Clamp the encoder ceiling to what the visitor's access link can carry;
      // an oversized request causes bufferbloat stutter, not better quality.
      maxBitrateMbps: clampBitrateForConnection(
        settings.maxBitrateMbps === 0
          ? getAutomaticMaxBitrateMbps(streamProfile.resolution, streamProfile.fps)
          : settings.maxBitrateMbps,
        readNavigatorConnection(),
      ),
      codec: resolveCodecPreference(settings.codec, settings.colorQuality, codecResults),
      colorQuality: settings.colorQuality,
      keyboardLayout: settings.keyboardLayout,
      gameLanguage: settings.gameLanguage,
      enableL4S: settings.enableL4S,
      enableCloudGsync: settings.enableCloudGsync,
      clientMode: settings.streamClientMode,
      nativeStreamerBackend: "gstreamer",
      transportMode: "webrtc",
      nativeCloudGsyncMode: settings.nativeCloudGsyncMode,
      nativeTransitionDiagnostics: settings.nativeTransitionDiagnostics,
      appLaunchMode:
        settings.controllerMode || settings.launchInConsoleMode
          ? "gamepadFriendly"
          : "default",
    };
  }, [
    codecResults,
    settings.codec,
    settings.colorQuality,
    settings.controllerMode,
    settings.enableCloudGsync,
    settings.enableL4S,
    settings.fps,
    settings.gameLanguage,
    settings.keyboardLayout,
    settings.launchInConsoleMode,
    settings.maxBitrateMbps,
    settings.nativeCloudGsyncMode,
    settings.nativeTransitionDiagnostics,
    settings.resolution,
    settings.streamClientMode,
    subscriptionInfo?.entitledResolutions,
  ]);

  const warmNativeStreamerForLaunch = useCallback((): void => {
    if (settings.streamClientMode !== "native") {
      return;
    }

    void window.openNow.getNativeStreamerStatus()
      .then((status) => {
        if (status.detected) {
          console.log("[NativeStreamer] Launch warm-up ready:", status.message);
        } else {
          console.warn("[NativeStreamer] Launch warm-up did not detect native streamer:", status.message);
        }
      })
      .catch((error) => {
        console.warn("[NativeStreamer] Launch warm-up failed:", error);
      });
  }, [settings.streamClientMode]);

  const resetSignalingRecoveryState = useCallback((options?: {
    keepExplicitShutdown?: boolean;
  }): void => {
    if (stableRecoveryResetTimerRef.current !== null) {
      window.clearTimeout(stableRecoveryResetTimerRef.current);
      stableRecoveryResetTimerRef.current = null;
    }
    if (remoteIceGraceTimerRef.current !== null) {
      window.clearTimeout(remoteIceGraceTimerRef.current);
      remoteIceGraceTimerRef.current = null;
    }
    if (iceDisconnectedRecoveryTimerRef.current !== null) {
      window.clearTimeout(iceDisconnectedRecoveryTimerRef.current);
      iceDisconnectedRecoveryTimerRef.current = null;
    }
    remoteIceSeenForSessionRef.current = null;
    remoteIceRecoveryGenerationRef.current = null;
    awaitingRecoveryRemoteIceRef.current = false;
    hasConfirmedRemoteIceRef.current = false;
    offerReceivedForLaunchRef.current = false;
    latestIceConnectionStateRef.current = "new";
    pendingControlledDisconnectsRef.current = 0;
    signalingRecoveryRef.current.generation += 1;
    signalingRecoveryRef.current.attemptCount = 0;
    signalingRecoveryRef.current.inFlight = null;
    signalingRecoveryRef.current.appId = null;
    if (!options?.keepExplicitShutdown) {
      signalingRecoveryRef.current.explicitShutdown = false;
    }
  }, []);

  const markExplicitSignalingShutdown = useCallback((): void => {
    if (stableRecoveryResetTimerRef.current !== null) {
      window.clearTimeout(stableRecoveryResetTimerRef.current);
      stableRecoveryResetTimerRef.current = null;
    }
    if (remoteIceGraceTimerRef.current !== null) {
      window.clearTimeout(remoteIceGraceTimerRef.current);
      remoteIceGraceTimerRef.current = null;
    }
    if (iceDisconnectedRecoveryTimerRef.current !== null) {
      window.clearTimeout(iceDisconnectedRecoveryTimerRef.current);
      iceDisconnectedRecoveryTimerRef.current = null;
    }
    remoteIceSeenForSessionRef.current = null;
    remoteIceRecoveryGenerationRef.current = null;
    awaitingRecoveryRemoteIceRef.current = false;
    hasConfirmedRemoteIceRef.current = false;
    offerReceivedForLaunchRef.current = false;
    latestIceConnectionStateRef.current = "new";
    pendingControlledDisconnectsRef.current = 0;
    signalingRecoveryRef.current.generation += 1;
    signalingRecoveryRef.current.explicitShutdown = true;
    signalingRecoveryRef.current.inFlight = null;
  }, []);

  const isRecoveryGenerationCurrent = useCallback((generation: number): boolean => {
    const state = signalingRecoveryRef.current;
    return state.generation === generation && !state.explicitShutdown;
  }, []);

  const scheduleStableRecoveryReset = useCallback((sessionId: string): void => {
    if (stableRecoveryResetTimerRef.current !== null) {
      window.clearTimeout(stableRecoveryResetTimerRef.current);
      stableRecoveryResetTimerRef.current = null;
    }

    stableRecoveryResetTimerRef.current = window.setTimeout(() => {
      stableRecoveryResetTimerRef.current = null;
      const activeSessionId = sessionRef.current?.sessionId;
      if (
        streamStatusRef.current !== "streaming"
        || !activeSessionId
        || activeSessionId !== sessionId
      ) {
        return;
      }
      console.log(
        `[Recovery] Stream remained stable for ${SIGNALING_RECOVERY_STABLE_RESET_DELAY_MS}ms; resetting recovery budget`,
      );
      resetSignalingRecoveryState({ keepExplicitShutdown: true });
    }, SIGNALING_RECOVERY_STABLE_RESET_DELAY_MS);
  }, [resetSignalingRecoveryState]);

  const disconnectSignalingControlled = useCallback(async (): Promise<void> => {
    pendingControlledDisconnectsRef.current += 1;
    await window.openNow.disconnectSignaling().catch(() => {});
  }, []);

  // Session ref sync
  useEffect(() => {
    sessionRef.current = session;
  }, [session]);

  useEffect(() => {
    const streamIsActive = streamStatus !== "idle" || session !== null || navbarActiveSession !== null;
    if (!streamIsActive) {
      runtimeSnapshotRef.current = null;
      clearRuntimeSnapshot();
      return;
    }

    const snapshot: RuntimeSnapshot = {
      version: 1,
      updatedAt: Date.now(),
      streamStatus,
      sessionId: session?.sessionId ?? navbarActiveSession?.sessionId ?? null,
      sessionAppId:
        (Number.isFinite(signalingRecoveryRef.current.appId ?? NaN) ? signalingRecoveryRef.current.appId : null) ??
        (navbarActiveSession ? navbarActiveSession.appId : null),
      streamingGameId: streamingGame?.id ?? null,
      streamingStore: streamingStore ?? null,
      recoveryAppId: signalingRecoveryRef.current.appId,
      resumeContext: session
        ? {
          sessionId: session.sessionId,
          serverIp: session.serverIp,
          streamingBaseUrl: session.streamingBaseUrl,
          signalingServer: session.signalingServer,
          signalingUrl: session.signalingUrl,
          appId: Number.isFinite(signalingRecoveryRef.current.appId ?? NaN) ? signalingRecoveryRef.current.appId ?? undefined : undefined,
          appLaunchMode: session.appLaunchMode,
          enablePersistingInGameSettings: session.enablePersistingInGameSettings,
          clientId: session.clientId,
          deviceId: session.deviceId,
        }
        : (navbarActiveSession?.sessionId && navbarActiveSession.serverIp)
          ? {
            sessionId: navbarActiveSession.sessionId,
            serverIp: navbarActiveSession.serverIp,
            streamingBaseUrl: navbarActiveSession.streamingBaseUrl,
            signalingUrl: navbarActiveSession.signalingUrl,
            appId: Number.isFinite(navbarActiveSession.appId) ? navbarActiveSession.appId : undefined,
            appLaunchMode: navbarActiveSession.appLaunchMode,
            enablePersistingInGameSettings: navbarActiveSession.enablePersistingInGameSettings,
          }
          : null,
    };

    runtimeSnapshotRef.current = snapshot;
    saveRuntimeSnapshot(snapshot);
  }, [navbarActiveSession, session, streamStatus, streamingGame?.id, streamingStore]);

  const persistRuntimeSnapshotNow = useCallback((): void => {
    const latestSession = sessionRef.current;
    const latestNavbarSession = navbarActiveSession;
    const hasActiveContext =
      streamStatusRef.current !== "idle" || latestSession !== null || latestNavbarSession !== null;
    if (!hasActiveContext) {
      runtimeSnapshotRef.current = null;
      clearRuntimeSnapshot();
      return;
    }

    const snapshot: RuntimeSnapshot = {
      version: 1,
      updatedAt: Date.now(),
      streamStatus: streamStatusRef.current,
      sessionId: latestSession?.sessionId ?? latestNavbarSession?.sessionId ?? null,
      sessionAppId:
        (Number.isFinite(signalingRecoveryRef.current.appId ?? NaN) ? signalingRecoveryRef.current.appId : null) ??
        (latestNavbarSession ? latestNavbarSession.appId : null),
      streamingGameId: streamingGame?.id ?? null,
      streamingStore: streamingStore ?? null,
      recoveryAppId: signalingRecoveryRef.current.appId,
        resumeContext: latestSession
          ? {
            sessionId: latestSession.sessionId,
            serverIp: latestSession.serverIp,
            streamingBaseUrl: latestSession.streamingBaseUrl,
            signalingServer: latestSession.signalingServer,
            signalingUrl: latestSession.signalingUrl,
            appId: Number.isFinite(signalingRecoveryRef.current.appId ?? NaN) ? signalingRecoveryRef.current.appId ?? undefined : undefined,
            appLaunchMode: latestSession.appLaunchMode,
            enablePersistingInGameSettings: latestSession.enablePersistingInGameSettings,
            clientId: latestSession.clientId,
            deviceId: latestSession.deviceId,
          }
          : (latestNavbarSession?.sessionId && latestNavbarSession.serverIp)
            ? {
              sessionId: latestNavbarSession.sessionId,
              serverIp: latestNavbarSession.serverIp,
              streamingBaseUrl: latestNavbarSession.streamingBaseUrl,
              signalingUrl: latestNavbarSession.signalingUrl,
              appId: Number.isFinite(latestNavbarSession.appId) ? latestNavbarSession.appId : undefined,
              appLaunchMode: latestNavbarSession.appLaunchMode,
              enablePersistingInGameSettings: latestNavbarSession.enablePersistingInGameSettings,
            }
          : null,
    };

    runtimeSnapshotRef.current = snapshot;
    saveRuntimeSnapshot(snapshot);
  }, [navbarActiveSession, streamingGame?.id, streamingStore]);

  useEffect(() => {
    const onBeforeUnload = (): void => {
      appUnloadingRef.current = true;
      persistRuntimeSnapshotNow();
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [persistRuntimeSnapshotNow]);

  // Keep a ref copy of `streamStatus` so async callbacks can observe latest value
  useEffect(() => {
    streamStatusRef.current = streamStatus;
  }, [streamStatus]);

  // Mark that the current launch spent time in queue so the ready chime only
  // fires for launches that actually waited (or while the tab is hidden).
  useEffect(() => {
    if (typeof queuePosition === "number" && queuePosition > 0) {
      wasQueuedRef.current = true;
    }
  }, [queuePosition]);

  // Deep link: /?game=<id> selects that game and opens the store page so a
  // shared link lands directly on the game details.
  useEffect(() => {
    try {
      const params = new URLSearchParams(window.location.search);
      const gameId = params.get("game");
      if (!gameId) {
        return;
      }
      params.delete("game");
      const rest = params.toString();
      window.history.replaceState(null, "", rest ? `${window.location.pathname}?${rest}` : window.location.pathname);
      setSelectedGameId(gameId);
      setCurrentPage("home");
    } catch {
      // Malformed history state; ignore the deep link.
    }
  }, []);

  // Notify once per distinct launch error while the tab is in the background.
  useEffect(() => {
    if (!launchError) {
      notifiedLaunchErrorRef.current = null;
      return;
    }
    if (notifiedLaunchErrorRef.current === launchError) {
      return;
    }
    notifiedLaunchErrorRef.current = launchError;
    if (settings.queueNotifications && document.visibilityState === "hidden") {
      notifyQueueFailed(
        t("notifications.failedTitle"),
        launchError.title || t("notifications.failedBody"),
      );
    }
  }, [launchError, settings.queueNotifications, t]);

  // Broadcast minimal session/loading state for UI listeners.
  useEffect(() => {
    const detail = {
      status: streamStatus,
      queuePosition,
      launchError: launchError ? { title: launchError.title, description: launchError.description, stage: launchError.stage, codeLabel: launchError.codeLabel } : null,
      gameTitle: streamingGame?.title ?? null,
      gameCover: streamingGame?.imageUrl ?? null,
      platformStore: streamingStore ?? null,
    };
    try {
      window.dispatchEvent(new CustomEvent("opennow:session-update", { detail }));
    } catch {
      // ignore
    }
  }, [streamStatus, queuePosition, launchError, streamingGame, streamingStore]);

  // Derived state

  const effectiveStreamingBaseUrl = useMemo(() => {
    if (settings.region.trim()) {
      return settings.region;
    }
    return selectedProvider?.streamingServiceUrl ?? "";
  }, [selectedProvider, settings.region]);

  const resolveSubscriptionInfoForLaunch = useCallback(async (): Promise<SubscriptionInfo | null> => {
    if (subscriptionInfo) {
      return subscriptionInfo;
    }

    const token = authSession?.tokens.idToken ?? authSession?.tokens.accessToken;
    if (!authSession || !token) {
      return null;
    }

    try {
      const subscription = await window.openNow.fetchSubscription({
        token,
        providerStreamingBaseUrl: effectiveStreamingBaseUrl,
        userId: authSession.user.userId,
      });
      setSubscriptionInfo(subscription);
      return subscription;
    } catch (error) {
      console.warn("Failed to resolve subscription before launch; using safe stream profile fallback:", error);
      return null;
    }
  }, [authSession, effectiveStreamingBaseUrl, subscriptionInfo]);

  const resolveInstallToPlayStreamingBaseUrl = useCallback(async (
    game: GameInfo,
    subscription: SubscriptionInfo | null,
    token: string | undefined,
  ): Promise<string | undefined> => {
    let availableRegions: StreamRegion[] = regions;
    if (availableRegions.length === 0) {
      try {
        availableRegions = await window.openNow.getRegions({ token });
        if (availableRegions.length > 0) {
          setRegions(availableRegions);
        }
      } catch (error) {
        console.warn("[I2P] Failed to load regions for persistent storage routing:", error);
      }
    }

    const storageRegionUrl = resolveInstallToPlayStorageRegionUrl(game, subscription, availableRegions);
    if (storageRegionUrl) {
      console.log("[I2P] Routing install-to-play launch to persistent storage region", {
        title: game.title,
        storageRegion: subscription?.storageAddon?.regionName,
        storageRegionUrl,
      });
    } else if (game.playType === "INSTALL_TO_PLAY") {
      console.warn("[I2P] No matching persistent storage region found; using selected/default region", {
        title: game.title,
        storageRegion: subscription?.storageAddon?.regionName,
      });
    }
    return storageRegionUrl ?? undefined;
  }, [regions]);

  const {
    activeQueueAd,
    activeQueueAdMediaUrl,
    effectiveAdState,
    handleQueueAdPlaybackEvent,
    queueAdPlaybackRef,
    queueAdPreviewRef,
  } = useQueueAdRuntime({
    authSession,
    effectiveStreamingBaseUrl,
    session,
    sessionRef,
    setQueuePosition,
    setSession,
    subscriptionInfo,
    t,
  });


  const refreshNavbarActiveSession = useCallback(async (
    sessionOverride?: AuthSession,
    streamingBaseUrlOverride?: string,
  ): Promise<void> => {
    const session = sessionOverride ?? authSession;
    if (!session) {
      setNavbarActiveSession(null);
      return;
    }
    const token = session.tokens.idToken ?? session.tokens.accessToken;
    const streamingBaseUrl = streamingBaseUrlOverride
      ?? (settings.region.trim() ? effectiveStreamingBaseUrl : session.provider.streamingServiceUrl);
    if (!token || !streamingBaseUrl) {
      setNavbarActiveSession(null);
      return;
    }
    try {
      const activeSessions = await window.openNow.getActiveSessions(token, streamingBaseUrl);
      const snapshot = runtimeSnapshotRef.current;
      const resumableSessions = activeSessions.filter((entry) => entry.status === 3 || entry.status === 2);
      const candidate =
        (snapshot?.sessionId
          ? resumableSessions.find((entry) => entry.sessionId === snapshot.sessionId)
          : undefined) ??
        (snapshot?.sessionAppId !== null && snapshot?.sessionAppId !== undefined
          ? resumableSessions.find((entry) => entry.appId === snapshot.sessionAppId)
          : undefined) ??
        resumableSessions[0] ??
        null;
      setNavbarActiveSession(candidate);
    } catch (error) {
      console.warn("Failed to refresh active sessions:", error);
    }
  }, [authSession, effectiveStreamingBaseUrl, settings.region]);

  refreshNavbarActiveSessionRef.current = refreshNavbarActiveSession;

  const gameTitleByAppId = useMemo(() => {
    const titles = new Map<number, string>();

    for (const game of allKnownGames) {
      const idsForGame = new Set<number>();
      const launchId = parseNumericId(game.launchAppId);
      if (launchId !== null) {
        idsForGame.add(launchId);
      }
      for (const variant of game.variants) {
        const variantId = parseNumericId(variant.id);
        if (variantId !== null) {
          idsForGame.add(variantId);
        }
      }
      for (const appId of idsForGame) {
        if (!titles.has(appId)) {
          titles.set(appId, game.title);
        }
      }
    }

    return titles;
  }, [allKnownGames]);

  const findGameContextForSession = useCallback((activeSession: ActiveSessionInfo) => {
    return findSessionContextForAppId(allKnownGames, variantByGameId, activeSession.appId);
  }, [allKnownGames, variantByGameId]);

  const stopSessionByTarget = useCallback(async (
    target: Pick<SessionStopRequest, "sessionId" | "zone" | "streamingBaseUrl" | "serverIp" | "clientId" | "deviceId"> | null | undefined,
  ): Promise<boolean> => {
    if (!target) {
      return false;
    }
    const token = authSession?.tokens.idToken ?? authSession?.tokens.accessToken;
    if (!token) {
      console.warn("Skipping session stop: missing auth token");
      return false;
    }
    await window.openNow.stopSession({
      token,
      streamingBaseUrl: target.streamingBaseUrl,
      serverIp: target.serverIp,
      zone: target.zone,
      sessionId: target.sessionId,
      clientId: target.clientId,
      deviceId: target.deviceId,
    });
    // Only the ids a launch is currently holding need remembering; the set is
    // capped so a long-lived tab cannot grow it without end.
    if (stoppedSessionIdsRef.current.size >= 64) {
      stoppedSessionIdsRef.current.clear();
    }
    stoppedSessionIdsRef.current.add(target.sessionId);
    return true;
  }, [authSession]);

  const rememberPendingSessionRelease = useCallback((
    target: Omit<PendingSessionRelease, "attempts"> & { attempts?: number },
  ): void => {
    pendingSessionReleasesRef.current = enqueuePendingSessionRelease(pendingSessionReleasesRef.current, target);
    savePendingSessionReleases(pendingSessionReleasesRef.current);
  }, []);

  /**
   * Replays the DELETEs a cancelled launch could not deliver.
   *
   * Runs before every launch and whenever the tab becomes visible again: a
   * leftover queued seat is the only thing standing between the visitor and a
   * fresh one, and GeForce NOW answers the retry with 3237093643
   * (「セッションの上限に達しました…」) until that seat is actually gone.
   */
  const flushPendingSessionReleases = useCallback(async (reason: string): Promise<void> => {
    const queued = pendingSessionReleasesRef.current;
    if (queued.length === 0) return;
    const result = await flushPendingReleases(queued, (entry) => stopSessionByTarget({
      sessionId: entry.sessionId,
      zone: entry.zone ?? "",
      streamingBaseUrl: entry.streamingBaseUrl,
      serverIp: entry.serverIp,
      clientId: entry.clientId,
      deviceId: entry.deviceId,
    }));
    pendingSessionReleasesRef.current = result.remaining;
    savePendingSessionReleases(result.remaining);
    if (result.released.length > 0) {
      console.log(`[Session] Released ${result.released.length} leftover session(s) (${reason})`);
    }
    if (result.abandoned.length > 0) {
      // The seat is gone upstream or permanently unreachable, so retrying it
      // forever would only delay the next launch.
      console.warn(`[Session] Giving up on ${result.abandoned.length} leftover session(s) (${reason})`);
    }
  }, [stopSessionByTarget]);

  /** Hands one seat back immediately (used when a launch aborts). */
  const releaseSessionSeat = useCallback(async (seat: PendingSessionRelease, reason: string): Promise<void> => {
    rememberPendingSessionRelease(seat);
    await flushPendingSessionReleases(reason);
  }, [flushPendingSessionReleases, rememberPendingSessionRelease]);

  useEffect(() => {
    if (!authSession) return;
    void flushPendingSessionReleases("tab visible");
    const onVisible = (): void => {
      if (document.visibilityState === "visible") {
        void flushPendingSessionReleases("tab visible");
      }
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [authSession, flushPendingSessionReleases]);

  useEffect(() => {
    if (!authSession || streamStatus !== "idle") {
      return;
    }
    void refreshNavbarActiveSession();
    const timer = window.setInterval(() => {
      void refreshNavbarActiveSession();
    }, 10000);
    return () => window.clearInterval(timer);
  }, [authSession, refreshNavbarActiveSession, streamStatus]);

  useEffect(() => {
    saveStoredCodecResults(codecResults);
  }, [codecResults]);


  useEffect(() => {
    if (codecResults || codecTesting || codecStartupTestAttemptedRef.current) {
      return;
    }
    codecStartupTestAttemptedRef.current = true;
    void runCodecTest();
  }, [codecResults, codecTesting, runCodecTest]);

  const shortcuts = useMemo(() => {
    const parseWithFallback = (value: string, fallback: string) => {
      const parsed = normalizeShortcut(value);
      return parsed.valid ? parsed : normalizeShortcut(fallback);
    };
    const toggleStats = parseWithFallback(settings.shortcutToggleStats, DEFAULT_SHORTCUTS.shortcutToggleStats);
    const togglePointerLock = parseWithFallback(settings.shortcutTogglePointerLock, DEFAULT_SHORTCUTS.shortcutTogglePointerLock);
    const toggleFullscreen = parseWithFallback(settings.shortcutToggleFullscreen, DEFAULT_SHORTCUTS.shortcutToggleFullscreen);
    const stopStream = parseWithFallback(settings.shortcutStopStream, DEFAULT_SHORTCUTS.shortcutStopStream);
    const toggleAntiAfk = parseWithFallback(settings.shortcutToggleAntiAfk, DEFAULT_SHORTCUTS.shortcutToggleAntiAfk);
    const toggleMicrophone = parseWithFallback(settings.shortcutToggleMicrophone, DEFAULT_SHORTCUTS.shortcutToggleMicrophone);
    const screenshot = parseWithFallback(settings.shortcutScreenshot, DEFAULT_SHORTCUTS.shortcutScreenshot);
    const recording = parseWithFallback(settings.shortcutToggleRecording, DEFAULT_SHORTCUTS.shortcutToggleRecording);
    return { toggleStats, togglePointerLock, toggleFullscreen, stopStream, toggleAntiAfk, toggleMicrophone, screenshot, recording };
  }, [
    settings.shortcutToggleStats,
    settings.shortcutTogglePointerLock,
    settings.shortcutToggleFullscreen,
    settings.shortcutStopStream,
    settings.shortcutToggleAntiAfk,
    settings.shortcutToggleMicrophone,
    settings.shortcutScreenshot,
    settings.shortcutToggleRecording,
  ]);

  const nativeStreamerShortcuts = useMemo(() => ({
    toggleStats: shortcuts.toggleStats.canonical,
    togglePointerLock: shortcuts.togglePointerLock.canonical,
    toggleFullscreen: shortcuts.toggleFullscreen.canonical,
    stopStream: shortcuts.stopStream.canonical,
    toggleAntiAfk: shortcuts.toggleAntiAfk.canonical,
    toggleMicrophone: shortcuts.toggleMicrophone.canonical,
    screenshot: "",
    toggleRecording: "",
  }), [shortcuts]);

  const buildSignalingConnectRequest = useCallback((activeSession: SessionInfo): SignalingConnectRequest => {
    const streamSettings = buildCurrentStreamSettings();
    return {
      sessionId: activeSession.sessionId,
      signalingServer: activeSession.signalingServer,
      signalingUrl: activeSession.signalingUrl,
      nativeStreamer: buildNativeStreamerSessionContext(activeSession, streamSettings, nativeStreamerShortcuts),
    };
  }, [buildCurrentStreamSettings, nativeStreamerShortcuts]);

  // Propagate shortcut binding changes to native process during active session
  useEffect(() => {
    if (streamStatus !== "streaming" || !session || !nativeStreamingRef.current) {
      return;
    }
    window.openNow.updateNativeShortcuts(nativeStreamerShortcuts);
  }, [nativeStreamerShortcuts, session, streamStatus]);

  const setSessionFullscreen = useCallback(async (nextFullscreen: boolean) => {
    const canUseNativeFullscreen = typeof window.openNow?.setFullscreen === "function";
    if (document.pointerLockElement) {
      clientRef.current?.suppressNextSyntheticEscapeOnPointerLockLoss();
    }

    if (canUseNativeFullscreen) {
      try {
        if (nextFullscreen) {
          if (!document.fullscreenElement) {
            await document.documentElement.requestFullscreen();
          }
        } else if (document.fullscreenElement) {
          await document.exitFullscreen();
        }
      } catch (error) {
        console.warn(`Failed to set DOM fullscreen state (${nextFullscreen ? "enter" : "exit"}):`, error);
      }

      try {
        await window.openNow.setFullscreen(nextFullscreen);
        setSessionFullscreenState(nextFullscreen);
      } catch (error) {
        console.warn(`Failed to set native fullscreen state (${nextFullscreen ? "enter" : "exit"}):`, error);
      }
      return;
    }

    try {
      if (nextFullscreen) {
        if (!document.fullscreenElement) {
          await document.documentElement.requestFullscreen();
        }
      } else if (document.fullscreenElement) {
        await document.exitFullscreen();
      }
    } catch {}

    setSessionFullscreenState(!!document.fullscreenElement);
  }, []);

  const toggleSessionFullscreen = useCallback(async () => {
    await setSessionFullscreen(!(sessionFullscreen || document.fullscreenElement));
  }, [sessionFullscreen, setSessionFullscreen]);

  useEffect(() => {
    const handleFullscreenChange = () => {
      if (typeof window.openNow?.setFullscreen === "function") {
        return;
      }
      setSessionFullscreenState(!!document.fullscreenElement);
    };

    document.addEventListener("fullscreenchange", handleFullscreenChange);
    return () => document.removeEventListener("fullscreenchange", handleFullscreenChange);
  }, []);

  const requestPointerLockCapture = useCallback(async (target: HTMLVideoElement) => {
    const lockTarget = (target.parentElement as HTMLElement | null) ?? target;
    const requestPointerLockCompat = async (
      options?: { unadjustedMovement?: boolean },
    ): Promise<void> => {
      const maybePromise = lockTarget.requestPointerLock(options as any) as unknown;
      if (maybePromise && typeof (maybePromise as Promise<void>).then === "function") {
        await (maybePromise as Promise<void>);
      }
    };

    if (settings.autoFullScreen && !(sessionFullscreen || document.fullscreenElement)) {
      await setSessionFullscreen(true);
    }

    await requestPointerLockCompat({ unadjustedMovement: true })
      .catch((err: DOMException) => {
        if (err.name === "NotSupportedError") {
          return requestPointerLockCompat();
        }
        throw err;
      })
      .catch(() => {});
  }, [sessionFullscreen, setSessionFullscreen, settings.autoFullScreen]);

  const handleRequestPointerLock = useCallback(() => {
    if (videoRef.current) {
      void requestPointerLockCapture(videoRef.current);
    }
  }, [requestPointerLockCapture]);

  const setNativeInputPaused = useCallback((paused: boolean): void => {
    if (!nativeStreamingRef.current && settings.streamClientMode !== "native") {
      return;
    }
    window.openNow.setNativeInputPaused(paused);
  }, [settings.streamClientMode]);

  const resolveExitPrompt = useCallback((confirmed: boolean) => {
    const resolver = exitPromptResolverRef.current;
    exitPromptResolverRef.current = null;
    setExitPrompt((prev) => (prev.open ? { ...prev, open: false } : prev));
    resolver?.(confirmed);
  }, []);

  const requestExitPrompt = useCallback((gameTitle: string): Promise<boolean> => {
    return new Promise((resolve) => {
      if (exitPromptResolverRef.current) {
        // Close any previous pending prompt to avoid dangling promises.
        exitPromptResolverRef.current(false);
      }
      exitPromptResolverRef.current = resolve;
      setExitPrompt({
        open: true,
        gameTitle: gameTitle || t("session.thisGame"),
      });
    });
  }, [t]);

  const handleExitPromptConfirm = useCallback(() => {
    resolveExitPrompt(true);
  }, [resolveExitPrompt]);

  const handleExitPromptCancel = useCallback(() => {
    resolveExitPrompt(false);
  }, [resolveExitPrompt]);

  useEffect(() => {
    return () => {
      if (exitPromptResolverRef.current) {
        exitPromptResolverRef.current(false);
        exitPromptResolverRef.current = null;
      }
    };
  }, []);

  const autoFullscreenRequestedRef = useRef(false);

  useEffect(() => {
    const isSessionConnecting = streamStatus === "connecting" || streamStatus === "streaming";
    const isNativeStreamerSession = settings.streamClientMode === "native" || nativeStreamingRef.current;
    if (!settings.autoFullScreen || !isSessionConnecting || isNativeStreamerSession) {
      autoFullscreenRequestedRef.current = false;
      return;
    }

    if (autoFullscreenRequestedRef.current || sessionFullscreen || document.fullscreenElement) {
      return;
    }

    autoFullscreenRequestedRef.current = true;
    void setSessionFullscreen(true);
  }, [sessionFullscreen, setSessionFullscreen, settings.autoFullScreen, settings.streamClientMode, streamStatus]);

  // Anti-AFK interval
  useEffect(() => {
    if (!isStreaming) {
      setAntiAfkAckNonce(0);
    }
  }, [isStreaming]);

  useEffect(() => {
    if (!antiAfkEnabled || streamStatus !== "streaming") return;
    if (nativeStreamingRef.current && !nativeInputBridgeReady) return;

    const interval = window.setInterval(() => {
      clientRef.current?.sendAntiAfkPulse();
    }, 240000); // 4 minutes

    return () => clearInterval(interval);
  }, [antiAfkEnabled, nativeInputBridgeReady, streamStatus]);

  // Periodically re-sync subscription playtime from backend while streaming.
  useEffect(() => {
    if (streamStatus !== "streaming" || !authSession) {
      return;
    }

    let cancelled = false;

    const syncPlaytime = async (): Promise<void> => {
      try {
        await loadSubscriptionInfo(authSession);
      } catch (error) {
        if (!cancelled) {
          console.warn("Failed to re-sync subscription playtime:", error);
        }
      }
    };

    void syncPlaytime();
    const timer = window.setInterval(() => {
      void syncPlaytime();
    }, PLAYTIME_RESYNC_INTERVAL_MS);

    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [authSession, loadSubscriptionInfo, streamStatus]);

  // Restore focus to video element when navigating away from Settings during streaming
  useEffect(() => {
    if (streamStatus === "streaming" && currentPage !== "settings" && videoRef.current) {
      // Small delay to let React finish rendering the new page
      const timer = window.setTimeout(() => {
        if (videoRef.current && document.activeElement !== videoRef.current) {
          videoRef.current.focus();
          console.log("[App] Restored focus to video element after leaving Settings");
        }
      }, 50);
      return () => clearTimeout(timer);
    }
  }, [currentPage, streamStatus]);


  useEffect(() => {
    if (streamStatus !== "streaming" || sessionStartedAtMs !== null) {
      return;
    }

    const evaluate = () => {
      const snapshot = diagnosticsStore.getSnapshot();
      const hasLiveFrames =
        snapshot.framesDecoded > 0 || snapshot.framesReceived > 0 || snapshot.renderFps > 0;
      if (hasLiveFrames) {
        setSessionStartedAtMs(Date.now());
        if (settings.queueNotifications && (wasQueuedRef.current || document.visibilityState === "hidden")) {
          const title = streamingGame?.title ?? null;
          notifyStreamReady(
            t("notifications.readyTitle"),
            title ? t("notifications.readyBody", { title }) : t("notifications.readyBodyGeneric"),
          );
        }
        wasQueuedRef.current = false;
      }
    };

    evaluate();
    const unsubscribe = diagnosticsStore.subscribe(evaluate);
    return unsubscribe;
  }, [sessionStartedAtMs, settings.queueNotifications, streamingGame, streamStatus, t]);

  useEffect(() => {
    if (freeTierSessionRemainingSeconds === null) {
      previousFreeTierRemainingSecondsRef.current = null;
      setLocalSessionTimerWarning(null);
      return;
    }

    const previousSeconds = previousFreeTierRemainingSecondsRef.current;

    if (hasCrossedWarningThreshold(previousSeconds, freeTierSessionRemainingSeconds, FREE_TIER_FINAL_MINUTE_WARNING_SECONDS)) {
      setLocalSessionTimerWarning({ stage: "free-tier-final-minute", shownAtMs: Date.now() });
    } else if (hasCrossedWarningThreshold(previousSeconds, freeTierSessionRemainingSeconds, FREE_TIER_15_MIN_WARNING_SECONDS)) {
      setLocalSessionTimerWarning({ stage: "free-tier-15m", shownAtMs: Date.now() });
    } else if (hasCrossedWarningThreshold(previousSeconds, freeTierSessionRemainingSeconds, FREE_TIER_30_MIN_WARNING_SECONDS)) {
      setLocalSessionTimerWarning({ stage: "free-tier-30m", shownAtMs: Date.now() });
    }

    previousFreeTierRemainingSecondsRef.current = freeTierSessionRemainingSeconds;
  }, [freeTierSessionRemainingSeconds]);

  useEffect(() => {
    if (!localSessionTimerWarning) return;

    const warning = localSessionTimerWarning;
    const remainingMs = Math.max(0, warning.shownAtMs + STREAM_WARNING_VISIBILITY_MS - Date.now());
    const timer = window.setTimeout(() => {
      setLocalSessionTimerWarning((current) => (current === warning ? null : current));
    }, remainingMs);
    return () => window.clearTimeout(timer);
  }, [localSessionTimerWarning]);

  useEffect(() => {
    if (!remoteStreamWarning) return;

    const warning = remoteStreamWarning;
    const timer = window.setTimeout(() => {
      setRemoteStreamWarning((current) => (current === warning ? null : current));
    }, STREAM_WARNING_VISIBILITY_MS);
    return () => window.clearTimeout(timer);
  }, [remoteStreamWarning]);

  // The colour pack paints the shell/panel/accent tokens, so it has to run
  // after the light/dark attribute is set: resolving "auto" first and then
  // painting keeps a single pass over the CSS variables.
  useEffect(() => {
    const paint = (): void => {
      applyTheme(settings.appTheme);
      applyThemePack(settings.themePack, {
        theme: settings.appTheme,
        accentColor: settings.appAccentColor,
        accentOverride: settings.themeAccentOverride,
      });
    };
    paint();

    if (settings.appTheme === "auto") {
      const mediaQuery = window.matchMedia("(prefers-color-scheme: dark)");
      mediaQuery.addEventListener("change", paint);
      return () => mediaQuery.removeEventListener("change", paint);
    }
    return undefined;
  }, [settings.appAccentColor, settings.appTheme, settings.themeAccentOverride, settings.themePack]);

  useEffect(() => {
    applyTranslucentUI(settings.translucentUI);
  }, [settings.translucentUI]);


  // Save settings when changed
  const updateSetting = useCallback(async <K extends keyof Settings>(key: K, value: Settings[K]) => {
    setSettings((prev) => ({ ...prev, [key]: value }));
    if (settingsLoaded) {
      await window.openNow.setSetting(key, value);
    }
    // If a running client exists, push certain settings live
    if (key === "mouseSensitivity") {
      try {
        (clientRef.current as any)?.setMouseSensitivity?.(value as number);
      } catch {
        // ignore
      }
    }
    if (key === "mouseAcceleration") {
      try {
        (clientRef.current as any)?.setMouseAccelerationPercent?.(value as number);
      } catch {
        // ignore
      }
    }
    if (key === "autoFullScreen") {
      try {
        (clientRef.current as any)?.setAutoFullScreen?.(value as boolean);
      } catch {
        // ignore
      }
    }
    if (key === "clipboardPaste") {
      try {
        (clientRef.current as any)?.setClipboardPasteEnabled?.(value as boolean);
      } catch {
        // ignore
      }
    }
    if (key === "nativeCursorOverlay") {
      try {
        clientRef.current?.setNativeCursorOverlayEnabled(value as boolean);
      } catch {
        // ignore
      }
    }
    if (key === "interactionMode") {
      // Applied mid-session: the settings page is reachable from the in-stream
      // sidebar, and waiting for the next launch to honour a mode change was the
      // whole complaint. Running the resolved capabilities (not the raw value)
      // keeps this in step with what the UI is showing.
      const next = resolveInteractionCapabilities(
        resolveInteractionMode(value, detectInteractionModeFromEnvironment()),
      );
      try {
        // Order matters: the overlay has to exist before it can be hidden, and
        // `setNativeCursorOverlayEnabled(false)` disposes it.
        if (next.hidePointer) {
          clientRef.current?.setNativeCursorOverlayEnabled(true);
        }
        clientRef.current?.setHideStreamPointer(next.hidePointer);
        if (!next.hidePointer) {
          // Leaving tablet mode restores the user's own overlay preference, so
          // this reads the current setting rather than assuming `true`.
          clientRef.current?.setNativeCursorOverlayEnabled(settings.nativeCursorOverlay);
        }
      } catch {
        // ignore
      }
    }
    if (key === "adaptiveBitrate") {
      try {
        clientRef.current?.setAdaptiveBitrateEnabled(value as boolean);
      } catch {
        // ignore
      }
    }
    if (key === "maxBitrateMbps") {
      try {
        const client = clientRef.current as any;
        if ((value as number) > 0) {
          client?.setUserBitrateCeilingKbps?.((value as number) * 1000);
          void client?.setMaxBitrateKbps?.((value as number) * 1000);
        }
      } catch {
        // ignore
      }
    }
    // `settings.nativeCursorOverlay` is read above to restore the overlay when
    // tablet mode is switched off; without it the closure would restore a stale
    // value from whenever the callback was last created.
  }, [settingsLoaded, settings.nativeCursorOverlay]);

  useEffect(() => {
    if (!settingsLoaded || !subscriptionInfo || settings.resolution === "auto") {
      return;
    }

    const entitledProfile = resolveEntitledStreamProfile(subscriptionInfo.entitledResolutions, {
      resolution: settings.resolution,
      fps: settings.fps,
    }) ?? SAFE_FALLBACK_STREAM_PROFILE;

    if (entitledProfile.resolution !== settings.resolution) {
      void updateSetting("resolution", entitledProfile.resolution);
    }
    if (entitledProfile.fps !== settings.fps) {
      void updateSetting("fps", entitledProfile.fps);
    }
  }, [
    settings.fps,
    settings.resolution,
    settingsLoaded,
    subscriptionInfo,
    updateSetting,
  ]);

  const handleMouseSensitivityChange = useCallback((value: number) => {
    void updateSetting("mouseSensitivity", value);
  }, [updateSetting]);

  const handleToggleFavoriteGame = useCallback((gameId: string): void => {
    const favorites = settings.favoriteGameIds;
    const exists = favorites.includes(gameId);
    const next = exists ? favorites.filter((id) => id !== gameId) : [...favorites, gameId];
    void updateSetting("favoriteGameIds", next);
  }, [settings.favoriteGameIds, updateSetting]);

  const handleToggleFavorite = useCallback((game: GameInfo): void => {
    handleToggleFavoriteGame(game.id);
  }, [handleToggleFavoriteGame]);

  // "Hide from library" / "Unhide": the desktop build keeps the ids in
  // settings, so the state survives a reload and the command palette can skip
  // them too.
  const handleToggleHidden = useCallback((game: GameInfo): void => {
    void updateSetting("hiddenGameIds", toggleHiddenGameId(settings.hiddenGameIds, game.id));
  }, [settings.hiddenGameIds, updateSetting]);

  const handleMouseAccelerationChange = useCallback((value: number) => {
    void updateSetting("mouseAcceleration", value);
  }, [updateSetting]);

  /* ── Collections ── */
  const handleOpenGameMenu = useCallback((game: GameInfo, event: { clientX: number; clientY: number }): void => {
    setGameMenu({ game, x: event.clientX, y: event.clientY });
  }, []);

  /** Leave settings for the Captures page (Recording section shortcut). */
  const handleOpenCapturesFromSettings = useCallback((): void => {
    setSettingsFocusSection(undefined);
    setCurrentPage("captures");
  }, []);

  /** Deep link into a settings section (e.g. Friends → controller settings). */
  const handleOpenSettingsSection = useCallback((section: SettingsSectionId): void => {
    setSettingsFocusSection(section);
    setPageBeforeSettings(currentPage === "settings" ? pageBeforeSettings : currentPage);
    setCurrentPage("settings");
  }, [currentPage, pageBeforeSettings]);

  const handleToggleGameInCollection = useCallback((collectionId: string, gameId: string): void => {
    setCollections((previous) => {
      const collection = previous.find((entry) => entry.id === collectionId);
      if (!collection) return previous;
      return collection.gameIds.includes(gameId)
        ? removeGameFromCollection(previous, collectionId, gameId)
        : addGameToCollection(previous, collectionId, gameId);
    });
  }, []);

  const handleSubmitCollection = useCallback((name: string): void => {
    const dialog = collectionDialog;
    if (!dialog) return;
    setCollections((previous) => {
      if (dialog.mode === "delete") {
        return dialog.collection ? deleteCollectionEntry(previous, dialog.collection.id) : previous;
      }
      if (dialog.mode === "rename") {
        if (!dialog.collection) return previous;
        return renameCollectionEntry(previous, dialog.collection.id, name) ?? previous;
      }
      const created = createCollectionEntry(name, previous, { gameId: dialog.gameId });
      return created ? [...previous, created] : previous;
    });
    setCollectionDialog(null);
  }, [collectionDialog]);

  const handleVideoShaderChange = useCallback((value: VideoShaderSettings) => {
    void updateSetting("videoShader", value);
  }, [updateSetting]);

  const handleExitApp = useCallback(() => {
    appUnloadingRef.current = true;
    persistRuntimeSnapshotNow();
    void window.openNow.quitApp().catch((error) => {
      console.warn("Failed to quit application:", error);
    });
  }, [persistRuntimeSnapshotNow]);

  const handleMicrophoneModeChange = useCallback((value: import("@shared/gfn").MicrophoneMode) => {
    // Keep UI responsive while still surfacing persistence failures.
    void updateSetting("microphoneMode", value).catch((error) => {
      console.warn("Failed to persist microphone mode setting:", error);
    });
  }, [updateSetting]);

  const resolveSessionClaimAppId = useCallback((existingSession: ActiveSessionInfo): string => {
    const trackedAppId = signalingRecoveryRef.current.appId;
    const persistedAppId = runtimeSnapshotRef.current?.sessionAppId ?? runtimeSnapshotRef.current?.recoveryAppId;
    if (Number.isFinite(existingSession.appId) && existingSession.appId > 0) {
      return String(existingSession.appId);
    }
    if (trackedAppId && Number.isFinite(trackedAppId)) {
      return String(trackedAppId);
    }
    if (persistedAppId && Number.isFinite(persistedAppId)) {
      return String(persistedAppId);
    }
    throw new Error("再開に必要なアプリ情報が進行中のセッションにありません。");
  }, []);

  const resolveResumeIdentity = useCallback((sessionId: string): { clientId?: string; deviceId?: string } => {
    const liveSession = sessionRef.current;
    if (liveSession?.sessionId === sessionId) {
      return {
        clientId: liveSession.clientId,
        deviceId: liveSession.deviceId,
      };
    }
    const persisted = runtimeSnapshotRef.current?.resumeContext;
    if (persisted?.sessionId === sessionId) {
      return {
        clientId: persisted.clientId,
        deviceId: persisted.deviceId,
      };
    }
    return {};
  }, []);

  const applyClaimedSessionAndConnect = useCallback(async (
    claimed: SessionInfo,
    expectedRecoveryGeneration?: number,
  ): Promise<void> => {
    const canProceedWithClaimedReconnect = (): boolean => {
      if (
        expectedRecoveryGeneration !== undefined
        && !isRecoveryGenerationCurrent(expectedRecoveryGeneration)
      ) {
        return false;
      }
      if (signalingRecoveryRef.current.explicitShutdown) {
        return false;
      }
      return true;
    };

    if (
      expectedRecoveryGeneration !== undefined
      && !isRecoveryGenerationCurrent(expectedRecoveryGeneration)
    ) {
      console.log("[Recovery] Skipping claimed session apply due to stale recovery generation");
      return;
    }

    console.log("Claimed session:", {
      sessionId: claimed.sessionId,
      signalingServer: claimed.signalingServer,
      signalingUrl: claimed.signalingUrl,
      status: claimed.status,
    });

    await sleep(1000);
    if (
      expectedRecoveryGeneration !== undefined
      && !isRecoveryGenerationCurrent(expectedRecoveryGeneration)
    ) {
      console.log("[Recovery] Skipping reconnect due to stale recovery generation after delay");
      return;
    }
    if (!canProceedWithClaimedReconnect()) {
      console.log("[Recovery] Skipping claimed session apply due to explicit shutdown");
      return;
    }

    // Mirror attemptSessionRecovery: tear down WebRTC + signaling before connecting to a new edge.
    // Avoids stale PeerConnection/video vs migrated CloudMatch connectionInfo (intermittent black screen on resume).
    const reconnectSource = expectedRecoveryGeneration !== undefined ? "recovery" : "resume";
    console.log(`[Stream] ${reconnectSource}: teardown WebRTC + signaling before reconnect`, {
      sessionId: claimed.sessionId,
      signalingServer: claimed.signalingServer,
      signalingUrl: claimed.signalingUrl,
      mediaConnectionInfo: claimed.mediaConnectionInfo,
    });
    clientRef.current?.dispose();
    clientRef.current = null;
    await disconnectSignalingControlled();
    awaitingRecoveryRemoteIceRef.current = expectedRecoveryGeneration !== undefined;

    setSession(claimed);
    sessionRef.current = claimed;
    nativeInputProtocolVersionRef.current = null;
    setNativeInputBridgeReady(false);
    setNativeInputCaptureActive(false);
    try {
      window.openNow.notifyPointerLockChange(false, true);
    } catch {
      /* best-effort */
    }
    setQueuePosition(undefined);
    setLaunchError(null);
    setStreamStatus("connecting");
    await window.openNow.connectSignaling(buildSignalingConnectRequest(claimed));
  }, [buildSignalingConnectRequest, disconnectSignalingControlled, isRecoveryGenerationCurrent]);

  const claimAndConnectSession = useCallback(async (existingSession: ActiveSessionInfo): Promise<void> => {
    const sid = existingSession.sessionId;
    const inflight = claimResumePromisesRef.current.get(sid);
    if (inflight) {
      console.log("[Resume] claimAndConnectSession: deduped — joining in-flight claim for session", sid);
      await inflight;
      return;
    }

    const resumePromiseHolder: { promise?: Promise<void> } = {};
    resumePromiseHolder.promise = (async (): Promise<void> => {
      try {
        const token = authSession?.tokens.idToken ?? authSession?.tokens.accessToken;
        if (!token) {
          throw new Error("セッション再開に必要なトークンがありません。");
        }
        if (!existingSession.serverIp) {
          throw new Error("進行中のセッションにサーバーアドレスがありません。ゲームをもう一度起動して新しいセッションを作成してください。");
        }
        warmNativeStreamerForLaunch();

        console.log("[Resume] claimAndConnectSession: invoking claimSession", {
          sessionId: existingSession.sessionId,
          serverIp: existingSession.serverIp,
          status: existingSession.status,
          appId: existingSession.appId,
        });

        const matchedContext = findGameContextForSession(existingSession);
        if (matchedContext) {
          setStreamingGame(matchedContext.game);
          setStreamingStore(matchedContext.variant?.store ?? null);
        } else {
          setStreamingStore(null);
        }

        const launchSubscription = await resolveSubscriptionInfoForLaunch();
        const streamSettings = buildCurrentStreamSettings(launchSubscription);
        const claimed = await window.openNow.claimSession({
          token,
          streamingBaseUrl: effectiveStreamingBaseUrl,
          serverIp: existingSession.serverIp,
          sessionId: existingSession.sessionId,
          ...resolveResumeIdentity(existingSession.sessionId),
          appId: resolveSessionClaimAppId(existingSession),
          appLaunchMode: existingSession.appLaunchMode,
          enablePersistingInGameSettings: existingSession.enablePersistingInGameSettings,
          settings: streamSettings,
        });

        await applyClaimedSessionAndConnect(claimed);
      } finally {
        const map = claimResumePromisesRef.current;
        const p = resumePromiseHolder.promise;
        if (p && map.get(sid) === p) {
          map.delete(sid);
        }
      }
    })();

    claimResumePromisesRef.current.set(sid, resumePromiseHolder.promise);
    await resumePromiseHolder.promise;
  }, [applyClaimedSessionAndConnect, authSession, buildCurrentStreamSettings, effectiveStreamingBaseUrl, findGameContextForSession, resolveResumeIdentity, resolveSessionClaimAppId, resolveSubscriptionInfoForLaunch, warmNativeStreamerForLaunch]);

  const attemptSessionRecovery = useCallback(async (reason: string): Promise<boolean> => {
    const recoveryState = signalingRecoveryRef.current;
    const recoveryGeneration = recoveryState.generation;
    const currentStatus = streamStatusRef.current;
    const currentSession = sessionRef.current;

    if (!isRecoveryGenerationCurrent(recoveryGeneration)) {
      console.log("[Recovery] Skipping signaling recovery after explicit shutdown");
      return false;
    }
    if (!RECOVERABLE_STREAM_STATUSES.includes(currentStatus)) {
      console.log("[Recovery] Stream status is not recoverable:", currentStatus);
      return false;
    }
    if (!currentSession) {
      console.warn("[Recovery] No active session available for signaling recovery");
      return false;
    }
    if (recoveryState.inFlight) {
      console.log("[Recovery] Reusing in-flight signaling recovery attempt");
      return recoveryState.inFlight;
    }

    const token = authSession?.tokens.idToken ?? authSession?.tokens.accessToken;
    if (!token) {
      throw new Error("実行中のセッションとの接続が切れ、再開に使えるログイントークンも残っていません。");
    }

    if (recoveryState.attemptCount >= SIGNALING_RECOVERY_ATTEMPT_DELAYS_MS.length) {
      console.warn("[Recovery] Recovery budget exhausted");
      // Give the visitor explicit closure instead of a silent trip back to
      // the home screen after the loading UI hangs.
      setLaunchError({
        stage: streamStatusToLoadingStage(streamStatusRef.current),
        title: t("errors.recoveryExhaustedTitle"),
        description: t("errors.recoveryExhaustedDescription"),
      });
      resetLaunchRuntime({ keepLaunchError: true, keepStreamingContext: true });
      void refreshNavbarActiveSession();
      launchInFlightRef.current = false;
      return false;
    }

    const attemptPromise = (async (): Promise<boolean> => {
      clientRef.current?.dispose();
      clientRef.current = null;
      setStreamStatus("connecting");
      await disconnectSignalingControlled();

      let lastError: Error | null = null;
      while (recoveryState.attemptCount < SIGNALING_RECOVERY_ATTEMPT_DELAYS_MS.length) {
        const attemptIndex = recoveryState.attemptCount;
        recoveryState.attemptCount += 1;
        const attemptNumber = recoveryState.attemptCount;
        const attemptDelayMs = SIGNALING_RECOVERY_ATTEMPT_DELAYS_MS[attemptIndex] ?? 0;

        console.warn(
          `[Recovery] Attempt ${attemptNumber}/${SIGNALING_RECOVERY_ATTEMPT_DELAYS_MS.length} after signaling disconnect: ${reason}`,
        );

        if (attemptDelayMs > 0) {
          await sleep(attemptDelayMs);
        }
        if (!isRecoveryGenerationCurrent(recoveryGeneration)) {
          console.log("[Recovery] Aborting attempt after explicit shutdown");
          return false;
        }

        try {
          const activeSessions = await window.openNow.getActiveSessions(token, effectiveStreamingBaseUrl);
          if (!isRecoveryGenerationCurrent(recoveryGeneration)) {
            console.log("[Recovery] Aborting attempt after active session lookup due to stale generation");
            return false;
          }
          const previousAppId = recoveryState.appId;
          const currentSessionId = currentSession.sessionId;
          const sameSessionCandidate =
            activeSessions.find((entry) => entry.sessionId === currentSessionId && entry.serverIp && isSessionReadyForConnect(entry.status)) ??
            null;

          let candidate = sameSessionCandidate;
          if (!candidate && previousAppId !== null) {
            candidate =
              activeSessions.find((entry) => (
                entry.appId === previousAppId &&
                entry.serverIp &&
                isSessionReadyForConnect(entry.status) &&
                entry.sessionId === currentSessionId
              )) ??
              activeSessions.find((entry) => (
                entry.appId === previousAppId &&
                entry.serverIp &&
                isSessionReadyForConnect(entry.status)
              )) ??
              null;
          }

          if (!candidate) {
            const persisted = runtimeSnapshotRef.current?.resumeContext;
            if (
              persisted &&
              persisted.sessionId === currentSessionId &&
              persisted.serverIp
            ) {
              candidate = {
                sessionId: persisted.sessionId,
                appId:
                  Number.isFinite(persisted.appId ?? NaN)
                    ? (persisted.appId as number)
                    : (previousAppId ?? 0),
                appLaunchMode: persisted.appLaunchMode,
                enablePersistingInGameSettings: persisted.enablePersistingInGameSettings,
                status: 2,
                serverIp: persisted.serverIp,
                streamingBaseUrl: persisted.streamingBaseUrl,
                signalingUrl: persisted.signalingUrl,
              };
              console.log("[Recovery] Falling back to persisted resume context", {
                sessionId: persisted.sessionId,
                serverIp: persisted.serverIp,
                appId: persisted.appId ?? previousAppId ?? null,
              });
            }
          }

          if (!candidate) {
            const hasQueueOnlyMatch = activeSessions.some((entry) => entry.sessionId === currentSessionId && entry.status === 1);
            if (hasQueueOnlyMatch) {
              throw new Error("セッションはまだキュー待ちのため、サーバーが準備完了にするまで引き継ぎできません。");
            }
            throw new Error("実行中のセッションが見つからないため再開できませんでした。");
          }

          if (!candidate.serverIp) {
            throw new Error("実行中のセッションにサーバーアドレスがないため再開できませんでした。");
          }

          const recoverySubscription = await resolveSubscriptionInfoForLaunch();
          const recoveryStreamSettings = buildCurrentStreamSettings(recoverySubscription);
          const claimed = await window.openNow.claimSession({
            token,
            streamingBaseUrl: effectiveStreamingBaseUrl,
            serverIp: candidate.serverIp,
            sessionId: candidate.sessionId,
            ...resolveResumeIdentity(candidate.sessionId),
            recoveryMode: true,
            appId: resolveSessionClaimAppId(candidate),
            appLaunchMode: candidate.appLaunchMode,
            enablePersistingInGameSettings: candidate.enablePersistingInGameSettings,
            settings: recoveryStreamSettings,
          });
          if (!isRecoveryGenerationCurrent(recoveryGeneration)) {
            console.log("[Recovery] Discarding claimed session due to stale recovery generation");
            return false;
          }

          const matchedContext = findGameContextForSession(candidate);
          if (matchedContext) {
            setStreamingGame(matchedContext.game);
            setStreamingStore(matchedContext.variant?.store ?? null);
          } else {
            setStreamingStore(null);
          }

          await applyClaimedSessionAndConnect(claimed, recoveryGeneration);
          if (!isRecoveryGenerationCurrent(recoveryGeneration)) {
            console.log("[Recovery] Recovery generation changed before connect completed");
            return false;
          }
          return true;
        } catch (error) {
          lastError = error instanceof Error ? error : new Error(String(error));
          console.warn(`[Recovery] Attempt ${attemptNumber} failed:`, lastError.message);
        }
      }

      if (lastError) {
        throw lastError;
      }
      return false;
    })();

    recoveryState.inFlight = attemptPromise;
    try {
      return await attemptPromise;
    } finally {
      if (signalingRecoveryRef.current.inFlight === attemptPromise) {
        signalingRecoveryRef.current.inFlight = null;
      }
    }
  }, [
    applyClaimedSessionAndConnect,
    authSession,
    disconnectSignalingControlled,
    effectiveStreamingBaseUrl,
    findGameContextForSession,
    isRecoveryGenerationCurrent,
    resolveResumeIdentity,
    resolveSessionClaimAppId,
    buildCurrentStreamSettings,
    resolveSubscriptionInfoForLaunch,
  ]);

  const handleExpectedNativeSessionClose = useCallback((reason: string): void => {
    console.log("[Recovery] Treating signaling close as ended session:", reason);
    const activeGameId = streamingGameRef.current?.id;
    if (activeGameId) {
      endPlaytimeSession(activeGameId);
    }
    markExplicitSignalingShutdown();
    clientRef.current?.dispose();
    clientRef.current = null;
    launchInFlightRef.current = false;
    resetLaunchRuntime();
    void refreshNavbarActiveSession();
  }, [endPlaytimeSession, markExplicitSignalingShutdown, refreshNavbarActiveSession, resetLaunchRuntime]);

  // Signaling events
  useEffect(() => {
    const ensureWebRtcClient = (): GfnWebRtcClient | null => {
      if (clientRef.current) {
        return clientRef.current;
      }
      if (!videoRef.current || !audioRef.current) {
        return null;
      }

      clientRef.current = new GfnWebRtcClient({
        videoElement: videoRef.current,
        audioElement: audioRef.current,
        autoFullScreen: settings.autoFullScreen,
        microphoneMode: settings.microphoneMode,
        microphoneDeviceId: settings.microphoneDeviceId || undefined,
        // Tablet mode needs the overlay ON even if the user turned it off: only
        // a client-drawn pointer can be suppressed. With the overlay disabled the
        // server bakes the pointer into the video frame, where no CSS or canvas
        // rule can remove it — tablet mode would appear not to work.
        nativeCursorOverlay: settings.nativeCursorOverlay || interaction.hidePointer,
        hideStreamPointer: interaction.hidePointer,
        pointerLockEnabled: interaction.pointerLock,
        // タブレットパソコン keeps the mouse path but must never capture the
        // pointer on its own — a bare tab switch used to put the session into
        // relative-mouse mode with no mouse use at all.
        autoPointerLockEnabled: interaction.autoPointerLock,
        adaptiveBitrate: settings.adaptiveBitrate,
        mouseSensitivity: settings.mouseSensitivity,
        mouseAcceleration: settings.mouseAcceleration,
        keyboardLayout: settings.keyboardLayout,
        clipboardPaste: settings.clipboardPaste,
        readClipboardText: readStreamClipboardText,
        onLog: (line: string) => console.log(`[WebRTC] ${line}`),
        onStats: (stats) => diagnosticsStore.set(stats),
        onTimeWarning: (warning) => {
          setRemoteStreamWarning({
            code: warning.code,
            message: warningMessage(t, warning.code),
            tone: warningTone(warning.code),
            secondsLeft: warning.secondsLeft,
          });
        },
        onMicStateChange: (state) => {
          console.log(`[App] Mic state: ${state.state}${state.deviceLabel ? ` (${state.deviceLabel})` : ""}`);
        },
        onControllerMetaPress: () => {
          if (streamStatusRef.current === "streaming") {
            dispatchStreamShortcutAction("toggleSidebar");
          }
        },
        onIceConnectionStateChange: (iceState) => {
          latestIceConnectionStateRef.current = iceState;
          if (iceDisconnectedRecoveryTimerRef.current !== null) {
            window.clearTimeout(iceDisconnectedRecoveryTimerRef.current);
            iceDisconnectedRecoveryTimerRef.current = null;
          }
          if (appUnloadingRef.current) {
            return;
          }
          if (streamStatusRef.current !== "streaming") {
            return;
          }
          if (iceState === "failed") {
            console.warn("[Recovery] ICE failed; attempting targeted recovery");
            void attemptSessionRecovery("ICE failed").catch((error) => {
              console.error("[Recovery] ICE-failed recovery failed:", error);
            });
            return;
          }
          if (iceState === "disconnected") {
            iceDisconnectedRecoveryTimerRef.current = window.setTimeout(() => {
              iceDisconnectedRecoveryTimerRef.current = null;
              if (appUnloadingRef.current || streamStatusRef.current !== "streaming") {
                return;
              }
              if (latestIceConnectionStateRef.current !== "disconnected") {
                return;
              }
              console.warn("[Recovery] ICE remained disconnected; attempting targeted recovery");
              void attemptSessionRecovery("ICE disconnected timeout").catch((error) => {
                console.error("[Recovery] ICE-disconnected recovery failed:", error);
              });
            }, ICE_DISCONNECTED_RECOVERY_GRACE_MS);
          }
        },
      });
      clientRef.current.setOutputVolume(streamVolume);
      clientRef.current.setMicrophoneLevel(streamMicLevel);
      if (settings.microphoneMode !== "disabled") {
        void clientRef.current.startMicrophone();
      }
      return clientRef.current;
    };

    const activateNativeInputForCurrentSession = (protocolVersion?: number): void => {
      const activeSession = sessionRef.current;
      if (!activeSession) {
        console.warn("[App] Received native stream event but no active session in sessionRef!");
        return;
      }
      const client = ensureWebRtcClient();
      if (!client) {
        console.warn("[App] Native stream event received before media elements were ready");
        return;
      }

      nativeStreamingRef.current = true;
      pendingControlledDisconnectsRef.current = 0;
      client.activateNativeInput(
        protocolVersion,
        {
          codec: resolveCodecPreference(settings.codec, settings.colorQuality, codecResults),
          colorQuality: settings.colorQuality,
          resolution: settings.resolution === "auto" ? DEVICE_STREAM_DEFAULTS.resolution : settings.resolution,
          fps: settings.fps,
          maxBitrateKbps: (settings.maxBitrateMbps === 0
            ? getAutomaticMaxBitrateMbps(
              settings.resolution === "auto" ? DEVICE_STREAM_DEFAULTS.resolution : settings.resolution,
              settings.fps,
            )
            : settings.maxBitrateMbps) * 1000,
        },
        {
          // Windows internal: RawInput on the child HWND (Electron click-through is flaky).
          // Linux: always Electron → IPC (External floating renderer is unsupported).
          // macOS internal: Electron → IPC. External floating window: always OS capture.
          electronInputBridge:
            /linux/i.test(`${navigator.platform} ${navigator.userAgent}`)
            || (
              !settings.nativeExternalRenderer
              && !navigator.platform.toLowerCase().includes("win")
            ),
        },
      );
      setLaunchError(null);
      setStreamStatus("streaming");
      scheduleStableRecoveryReset(activeSession.sessionId);
    };

    const unsubscribe = window.openNow.onSignalingEvent(async (event: MainToRendererSignalingEvent) => {
      console.log(`[App] Signaling event: ${event.type}`, event.type === "offer" ? `(SDP ${event.sdp.length} chars)` : "", event.type === "remote-ice" ? event.candidate : "");
      try {
        if (event.type === "offer") {
          offerReceivedForLaunchRef.current = true;
          pendingControlledDisconnectsRef.current = 0;
          const activeSession = sessionRef.current;
          if (!activeSession) {
            console.warn("[App] Received offer but no active session in sessionRef!");
            return;
          }
          const shouldEnforceRemoteIceGrace = awaitingRecoveryRemoteIceRef.current;
          remoteIceSeenForSessionRef.current = null;
          hasConfirmedRemoteIceRef.current = false;
          if (remoteIceGraceTimerRef.current !== null) {
            window.clearTimeout(remoteIceGraceTimerRef.current);
            remoteIceGraceTimerRef.current = null;
          }
          const expectedSessionId = activeSession.sessionId;
          const recoveryGenerationAtOffer = signalingRecoveryRef.current.generation;
          if (shouldEnforceRemoteIceGrace) {
            remoteIceGraceTimerRef.current = window.setTimeout(() => {
              remoteIceGraceTimerRef.current = null;
              if (sessionRef.current?.sessionId !== expectedSessionId) {
                return;
              }
              if (remoteIceSeenForSessionRef.current === expectedSessionId) {
                return;
              }
              if (remoteIceRecoveryGenerationRef.current === recoveryGenerationAtOffer) {
                return;
              }
              if (!RECOVERABLE_STREAM_STATUSES.includes(streamStatusRef.current)) {
                return;
              }
              awaitingRecoveryRemoteIceRef.current = false;
              remoteIceRecoveryGenerationRef.current = recoveryGenerationAtOffer;
              console.warn(
                `[Recovery] No remote ICE received within ${SIGNALING_REMOTE_ICE_GRACE_MS}ms after offer; forcing targeted recovery`,
              );
              void attemptSessionRecovery("No remote ICE received after offer").catch((error) => {
                console.error("[Recovery] ICE-timeout recovery failed:", error);
              });
            }, SIGNALING_REMOTE_ICE_GRACE_MS);
          }
          console.log("[App] Active session for offer:", JSON.stringify({
            sessionId: activeSession.sessionId,
            serverIp: activeSession.serverIp,
            signalingServer: activeSession.signalingServer,
            mediaConnectionInfo: activeSession.mediaConnectionInfo,
            iceServersCount: activeSession.iceServers?.length,
          }));

          const client = ensureWebRtcClient();

          if (client) {
            await client.handleOffer(event.sdp, activeSession, {
              codec: resolveCodecPreference(settings.codec, settings.colorQuality, codecResults),
              colorQuality: settings.colorQuality,
              resolution: fitResolutionToDisplay(settings.resolution === "auto" ? DEVICE_STREAM_DEFAULTS.resolution : settings.resolution),
              fps: settings.fps,
              maxBitrateKbps: clampBitrateForConnection(
                settings.maxBitrateMbps === 0
                  ? getAutomaticMaxBitrateMbps(
                    settings.resolution === "auto" ? DEVICE_STREAM_DEFAULTS.resolution : settings.resolution,
                    settings.fps,
                  )
                  : settings.maxBitrateMbps,
                readNavigatorConnection(),
              ) * 1000,
              nativeTransitionDiagnostics: settings.nativeTransitionDiagnostics,
            });
            setLaunchError(null);
            setStreamStatus("streaming");
            scheduleStableRecoveryReset(activeSession.sessionId);
            console.log(
              "[Stream] Offer applied; use [WebRTC] logs for ICE/video dimensions. signalingServer=%s media=%s",
              activeSession.signalingServer,
              activeSession.mediaConnectionInfo
                ? `${activeSession.mediaConnectionInfo.ip}:${activeSession.mediaConnectionInfo.port}`
                : "n/a",
            );
          }
        } else if (event.type === "native-stream-started") {
          console.log("[App] Native streamer started:", event.message ?? "");
          activateNativeInputForCurrentSession(nativeInputProtocolVersionRef.current ?? undefined);
        } else if (event.type === "native-input-ready") {
          console.log("[App] Native input protocol ready:", event.protocolVersion);
          nativeInputProtocolVersionRef.current = event.protocolVersion;
          setNativeInputBridgeReady(true);
          clientRef.current?.setNativeInputProtocolVersion(event.protocolVersion);
          if (nativeStreamingRef.current || sessionRef.current) {
            activateNativeInputForCurrentSession(event.protocolVersion);
          }
        } else if (event.type === "native-shortcut") {
          handleStreamShortcutActionRef.current?.(event.action);
        } else if (event.type === "native-clipboard-paste") {
          if (settings.clipboardPaste && (!nativeStreamingRef.current || nativeInputBridgeReady)) {
            void sendStreamClipboardPaste(clientRef.current);
          }
        } else if (event.type === "native-input-capture-changed") {
          setNativeInputCaptureActive(event.captured);
          // Treat OS RawInput capture like pointer lock so main-process Escape
          // interception keeps Chromium from exiting fullscreen on tap.
          try {
            window.openNow.notifyPointerLockChange(event.captured);
          } catch {
            /* best-effort */
          }
        } else if (event.type === "native-stream-stats") {
          diagnosticsStore.set(mergeNativeStreamStats(
            diagnosticsStore.getSnapshot(),
            event.stats,
          ));
        } else if (event.type === "native-stream-transition") {
          diagnosticsStore.set({
            ...diagnosticsStore.getSnapshot(),
            nativeRendererActive: true,
            nativeTransitionSummary: event.transition.summary,
            nativeRequestedFps: event.transition.requestedFps,
            nativeCapsFramerate: event.transition.capsFramerate,
            nativeQueueMode: event.transition.queueMode,
            lagReasonDetail: event.transition.summary ?? "ネイティブ映像の切り替えを検出しました",
          });
        } else if (event.type === "native-stream-stopped") {
          const reason = event.reason ?? "Native streamer stopped";
          console.warn("[App] Native streamer stopped:", reason);
          nativeStreamingRef.current = false;
          nativeInputProtocolVersionRef.current = null;
          setNativeInputBridgeReady(false);
          setNativeInputCaptureActive(false);
          try {
            window.openNow.notifyPointerLockChange(false, true);
          } catch {
            /* best-effort */
          }
          clientRef.current?.dispose();
          clientRef.current = null;
          launchInFlightRef.current = false;

          if (appUnloadingRef.current) {
            console.log("[Recovery] Ignoring native streamer stop during app shutdown");
            return;
          }
          if (streamStatusRef.current === "streaming" && isExpectedNativeSessionClose(reason)) {
            handleExpectedNativeSessionClose(reason);
            return;
          }
          if (
            signalingRecoveryRef.current.explicitShutdown
            || !RECOVERABLE_STREAM_STATUSES.includes(streamStatusRef.current)
          ) {
            console.log("[Recovery] Ignoring native streamer stop after explicit shutdown or non-recoverable status");
            return;
          }

          const recovered = await attemptSessionRecovery(reason).catch((error) => {
            console.error("[Recovery] Native streamer recovery failed:", error);
            return false;
          });
          if (!recovered) {
            if (
              signalingRecoveryRef.current.explicitShutdown
              || !RECOVERABLE_STREAM_STATUSES.includes(streamStatusRef.current)
            ) {
              console.log("[Recovery] Ignoring native streamer stop after explicit shutdown or non-recoverable status");
              return;
            }
            setLaunchError({
              stage: streamStatusToLoadingStage(streamStatusRef.current),
              title: t("errors.nativeStreamerStoppedTitle"),
              description: t("errors.nativeStreamerStoppedDescription"),
            });
            resetLaunchRuntime({ keepLaunchError: true, keepStreamingContext: true });
            void refreshNavbarActiveSession();
            launchInFlightRef.current = false;
          }
        } else if (event.type === "remote-ice") {
          remoteIceSeenForSessionRef.current = sessionRef.current?.sessionId ?? null;
          hasConfirmedRemoteIceRef.current = true;
          awaitingRecoveryRemoteIceRef.current = false;
          if (remoteIceGraceTimerRef.current !== null) {
            window.clearTimeout(remoteIceGraceTimerRef.current);
            remoteIceGraceTimerRef.current = null;
          }
          await clientRef.current?.addRemoteCandidate(event.candidate);
        } else if (event.type === "disconnected") {
          if (appUnloadingRef.current) {
            console.log("[Recovery] Ignoring signaling disconnect during app shutdown");
            return;
          }
          // A bare "socket closed"/BYE only means "session ended normally"
          // once the stream actually got going. During the launch/connecting
          // phase it means the rig never delivered the offer — that is a
          // failure and must surface an error instead of silently dropping
          // back to the home screen.
          if (streamStatusRef.current === "idle") {
            console.log("[Recovery] Ignoring signaling disconnect while idle");
            return;
          }
          const sessionEverConnected =
            hasConfirmedRemoteIceRef.current ||
            streamStatusRef.current === "streaming" ||
            nativeStreamingRef.current;
          if (sessionEverConnected && isExpectedNativeSessionClose(event.reason)) {
            handleExpectedNativeSessionClose(event.reason);
            return;
          }
          const iceState = latestIceConnectionStateRef.current;
          if (
            (hasConfirmedRemoteIceRef.current && iceState === "new") ||
            iceState === "connected" ||
            iceState === "completed" ||
            iceState === "checking"
          ) {
            console.log(`[Recovery] Ignoring signaling disconnect while ICE state is ${iceState}`);
            return;
          }
          // Official-style behavior: if the attach never reached a confirmed remote ICE
          // handshake, do not auto-recover. Fail this attempt and require explicit resume.
          if (!hasConfirmedRemoteIceRef.current) {
            console.warn(
              `[Recovery] Skipping auto-recovery: disconnected before remote ICE handshake (offerReceived=${offerReceivedForLaunchRef.current}, reason=${event.reason})`,
            );
            clientRef.current?.dispose();
            clientRef.current = null;
            setLaunchError({
              stage: streamStatusToLoadingStage(streamStatusRef.current),
              title: t("errors.sessionConnectionLostTitle"),
              description: offerReceivedForLaunchRef.current
                ? t("errors.resumeAttachFailedDescription")
                : t("errors.noOfferDescription"),
            });
            resetLaunchRuntime({ keepLaunchError: true, keepStreamingContext: true });
            void refreshNavbarActiveSession();
            launchInFlightRef.current = false;
            return;
          }
          if (remoteIceGraceTimerRef.current !== null) {
            window.clearTimeout(remoteIceGraceTimerRef.current);
            remoteIceGraceTimerRef.current = null;
          }
          remoteIceSeenForSessionRef.current = null;
          awaitingRecoveryRemoteIceRef.current = false;
          if (pendingControlledDisconnectsRef.current > 0) {
            pendingControlledDisconnectsRef.current -= 1;
            console.log("[Recovery] Ignoring controlled signaling disconnect");
            return;
          }
          console.warn("Signaling disconnected:", event.reason);
          const recovered = await attemptSessionRecovery(event.reason).catch((error) => {
            console.error("[Recovery] Signaling recovery failed:", error);
            throw error;
          });
          if (!recovered) {
            if (
              signalingRecoveryRef.current.explicitShutdown
              || !RECOVERABLE_STREAM_STATUSES.includes(streamStatusRef.current)
            ) {
              console.log("[Recovery] Ignoring disconnect after explicit shutdown or non-recoverable status");
              return;
            }
            clientRef.current?.dispose();
            clientRef.current = null;
            setLaunchError({
              stage: streamStatusToLoadingStage(streamStatusRef.current),
              title: t("errors.sessionConnectionLostTitle"),
              description: t("errors.sessionConnectionLostDescription"),
            });
            resetLaunchRuntime({ keepLaunchError: true, keepStreamingContext: true });
            void refreshNavbarActiveSession();
            launchInFlightRef.current = false;
          }
        } else if (event.type === "error") {
          console.error("Signaling error:", event.message);
        }
      } catch (error) {
        if (appUnloadingRef.current) {
          console.log("[Recovery] Suppressing signaling handler errors during app shutdown");
          return;
        }
        if (
          signalingRecoveryRef.current.explicitShutdown
          || !RECOVERABLE_STREAM_STATUSES.includes(streamStatusRef.current)
        ) {
          console.log("[Recovery] Suppressing signaling error after explicit shutdown or non-recoverable status");
          return;
        }
        console.error("Signaling event error:", error);
        clientRef.current?.dispose();
        clientRef.current = null;
        const message = error instanceof Error ? error.message : t("errors.sessionResumeFailedDescription");
        setLaunchError({
          stage: streamStatusToLoadingStage(streamStatusRef.current),
          title: t("errors.sessionConnectionLostTitle"),
          description: message,
        });
        resetLaunchRuntime({ keepLaunchError: true, keepStreamingContext: true });
        void refreshNavbarActiveSession();
        launchInFlightRef.current = false;
      }
    });

    return () => unsubscribe();
  }, [attemptSessionRecovery, diagnosticsStore, handleExpectedNativeSessionClose, nativeInputBridgeReady, refreshNavbarActiveSession, resetLaunchRuntime, scheduleStableRecoveryReset, settings, streamMicLevel, streamVolume, t]);

  // Play game handler
  const handlePlayGame = useCallback(async (game: GameInfo, options?: { bypassGuards?: boolean; streamingBaseUrl?: string; variantId?: string }) => {
    if (!selectedProvider) return;

    // Request notification permission inside the Play click gesture so the
    // browser accepts it; harmless no-op when already granted/denied.
    wasQueuedRef.current = false;
    if (settings.queueNotifications) {
      void ensureNotificationPermission();
    }

    console.log("handlePlayGame entry", {
      title: game.title,
      launchInFlight: launchInFlightRef.current,
      streamStatus,
      bypass: options?.bypassGuards ?? false,
    });

    if (!options?.bypassGuards && (launchInFlightRef.current || streamStatus !== "idle" || navbarSessionActionInFlightRef.current)) {
      console.warn("Ignoring play request: launch already in progress or stream not idle", {
        inFlight: launchInFlightRef.current,
        streamStatus,
        navbarSessionAction: navbarSessionActionInFlightRef.current,
      });
      return;
    }

    const selectedVariantId = options?.variantId ?? variantByGameId[game.id] ?? defaultVariantId(game);
    const selectedVariant = getSelectedVariant(game, selectedVariantId);
    const epicOwnershipError = getEpicOwnershipLaunchError(selectedVariant);
    if (epicOwnershipError) {
      setStreamingGame(game);
      setStreamingStore(selectedVariant?.store ?? null);
      setLaunchError({
        stage: "queue",
        title: epicOwnershipError.title,
        description: epicOwnershipError.description,
      });
      return;
    }

    launchInFlightRef.current = true;
    launchAbortRef.current = false;
    resetSignalingRecoveryState();
    let loadingStep: StreamLoadingStatus = "queue";
    const updateLoadingStep = (next: StreamLoadingStatus): void => {
      loadingStep = next;
      setStreamStatus(next);
    };

    setSessionStartedAtMs(null);
    setRemoteStreamWarning(null);
    setLocalSessionTimerWarning(null);
    setLaunchError(null);
    resetStatsOverlayToPreference();
    startPlaytimeSession(game.id);
    updateLoadingStep("queue");
    setQueuePosition(undefined);
    warmNativeStreamerForLaunch();
    let launchGameContext: GameInfo = game;
    // The seat this launch reserved, so every abort path inside the try below
    // can hand it back instead of leaving it to count against the session
    // limit. Declared out here because the catch/finally need it too.
    let launchSeat: PendingSessionRelease | null = null;
    const abandonLaunch = async (reason: string): Promise<void> => {
      const seat = launchSeat;
      launchSeat = null;
      // `handleStopStream` may already have deleted this seat while the
      // create/poll was in flight; replaying the DELETE would only produce an
      // upstream "session not found" and re-queue it for nothing.
      if (!seat || stoppedSessionIdsRef.current.has(seat.sessionId)) {
        return;
      }
      await releaseSessionSeat(seat, reason);
    };

    try {
      const token = authSession?.tokens.idToken ?? authSession?.tokens.accessToken;

      // Resolve appId
      let appId: string | null = null;
      if (isNumericId(selectedVariantId)) {
        appId = selectedVariantId;
      } else if (isNumericId(game.launchAppId)) {
        appId = game.launchAppId;
      }

      if (!appId && token) {
        try {
          const resolved = await window.openNow.resolveLaunchAppId({
            token,
            providerStreamingBaseUrl: effectiveStreamingBaseUrl,
            proxyUrl: activeSessionProxyUrl,
            appIdOrUuid: game.uuid ?? selectedVariantId,
          });
          if (resolved && isNumericId(resolved)) {
            appId = resolved;
          }
        } catch {
          // Ignore resolution errors
        }
      }

      if (!appId) {
        throw new Error("このゲームの数値の appId を解決できませんでした。");
      }

      const numericAppId = Number(appId);
      signalingRecoveryRef.current.appId = numericAppId;
      const matchedGameContext = findSessionContextForAppId(allKnownGames, variantByGameId, numericAppId) ?? {
        game,
        variant: selectedVariant,
      };
      const launchVariant = matchedGameContext.variant ?? selectedVariant;
      launchGameContext = matchedGameContext.game;
      setStreamingGame(matchedGameContext.game);
      setStreamingStore(launchVariant?.store ?? null);

      const launchSubscription = await resolveSubscriptionInfoForLaunch();
      const streamSettings = buildCurrentStreamSettings(launchSubscription);
      const i2pStorageRegionBaseUrl = await resolveInstallToPlayStreamingBaseUrl(
        matchedGameContext.game,
        launchSubscription,
        token || undefined,
      );
      const launchStreamingBaseUrl = i2pStorageRegionBaseUrl ?? options?.streamingBaseUrl ?? effectiveStreamingBaseUrl;
      let existingSessionStrategy: ExistingSessionStrategy | undefined;

      // A cancelled queue leaves a live seat that still counts toward the
      // concurrent-session limit. Release those before we look at (or add to)
      // the account's sessions, or the POST below is answered with 3237093643:
      // 「セッションの上限に達しました。すでに別のセッションが実行中の可能性があります。」
      await flushPendingSessionReleases("launch");

      // Check for active sessions first
      if (token) {
        try {
          const activeSessions = await window.openNow.getActiveSessions(token, launchStreamingBaseUrl);
          if (activeSessions.length > 0) {
            // Only claim sessions that are already paused/ready (status 2 or 3).
            // Status=1 sessions are still in queue/setup; sending a RESUME claim
            // skips the queue/ad phase entirely. Let them fall through to
            // createSession so the polling loop handles queue position and ads.
            const matchingSession = activeSessions.find((entry) => entry.appId === numericAppId && (entry.status === 2 || entry.status === 3)) ?? null;
            const otherSession = activeSessions.find((s) => s.status === 2 || s.status === 3) ?? null;

            if (matchingSession) {
              await claimAndConnectSession(matchingSession);
              setNavbarActiveSession(null);
              return;
            }

            if (otherSession) {
              const choice = await window.openNow.showSessionConflictDialog();
              if (choice === "cancel") {
                resetLaunchRuntime();
                return;
              }
              if (choice === "resume") {
                await claimAndConnectSession(otherSession);
                setNavbarActiveSession(null);
                return;
              }
              if (choice === "new") {
                existingSessionStrategy = "force-new";
              }
            }
          }
        } catch (error) {
          console.error("Failed to claim/resume session:", error);
          // Continue to create new session
        }
      }

      const sessionProxyUrl = activeSessionProxyUrl;

      // Create new session
      const createSessionInput = {
        token: token || undefined,
        streamingBaseUrl: launchStreamingBaseUrl,
        appId,
        internalTitle: game.title,
        accountLinked: chooseAccountLinked(game, selectedVariant),
        enablePersistingInGameSettings: settings.enablePersistingInGameSettings,
        supportsInGameSettingsPersistence: launchVariant?.supportsInGameSettingsPersistence === true,
        existingSessionStrategy,
        proxyUrl: sessionProxyUrl,
        zone: "prod",
        settings: streamSettings,
      };
      // GFN occasionally abandons a queued free-tier session (code 69) or
      // removes its queue server for maintenance (71). Re-queue automatically
      // before surfacing an error — and switch launch bases between attempts:
      // an abandoned queue zone rarely recovers within minutes, while the
      // account/region default base draws from a different pool.
      // Install-to-play storage-region routing must never be varied.
      const MAX_AUTO_REQUEUES = 2;
      let autoRequeueCount = 0;
      const requeueBases: string[] = i2pStorageRegionBaseUrl
        ? [launchStreamingBaseUrl]
        : [...new Set([launchStreamingBaseUrl, effectiveStreamingBaseUrl].filter(Boolean))];

      // POST /v2/session itself can also answer with the account's previous
      // abandoned queue record (statusCode 69 with the same statusDescription
      // hash for minutes afterwards). Retry with the alternating base so the
      // next attempt lands on a different zone LB and draws a fresh queue.
      let newSession: SessionInfo;
      while (true) {
        try {
          newSession = await window.openNow.createSession(createSessionInput);
          launchSeat = {
            sessionId: newSession.sessionId,
            streamingBaseUrl: newSession.streamingBaseUrl ?? launchStreamingBaseUrl,
            serverIp: newSession.serverIp,
            zone: newSession.zone ?? "prod",
            clientId: newSession.clientId,
            deviceId: newSession.deviceId,
            attempts: 0,
          };
          // Even a "successful" create can arrive after the visitor pressed
          // cancel: the abort latch was set while the POST was in flight, and
          // the seat it just reserved is ours.
          if (launchAbortRef.current) {
            await abandonLaunch("launch cancelled");
            return;
          }
          break;
        } catch (createError) {
          const createUpstreamCode = (createError as { upstreamCode?: number } | null)?.upstreamCode;
          const createAbandoned = createUpstreamCode === 69
            || createUpstreamCode === 71
            || /abandoned/i.test(createError instanceof Error ? createError.message : "");
          if (!createAbandoned || autoRequeueCount >= MAX_AUTO_REQUEUES || launchAbortRef.current) {
            throw createError;
          }
          autoRequeueCount += 1;
          const retryBase = requeueBases.length > 1
            ? requeueBases[autoRequeueCount % requeueBases.length]
            : launchStreamingBaseUrl;
          console.warn(
            `[Launch] createSession hit a stale abandoned queue record (code ${createUpstreamCode ?? "n/a"}); ` +
            `retry ${autoRequeueCount}/${MAX_AUTO_REQUEUES} via ${retryBase || "provider default"}`,
          );
          createSessionInput.streamingBaseUrl = retryBase;
        }
      }

      setSession(newSession);
      setQueuePosition(newSession.queuePosition);

      // Poll for readiness.
      // Queue and setup/starting modes wait indefinitely until the session becomes ready
      // or the launch is explicitly aborted. Some rigs take much longer than 180s.
      let finalSession: SessionInfo | null = null;
      let latestSession = newSession;
      let isInQueueMode = isSessionInQueue(newSession);
      let attempt = 0;

      while (true) {
        attempt++;

        const pollIntervalMs = shouldUseQueueAdPolling(latestSession, subscriptionInfo, authSession)
          ? SESSION_AD_POLL_INTERVAL_MS
          : SESSION_READY_POLL_INTERVAL_MS;

        // Sleep in small ticks during ad-polling intervals so the loop can react
        // quickly when reportSessionAd clears isAdsRequired (which only updates
        // sessionRef, not the local latestSession variable).  Standard 2 s intervals
        // are kept as a single sleep since they're already short.
        if (pollIntervalMs > SESSION_READY_POLL_INTERVAL_MS) {
          const tickMs = 500;
          let elapsed = 0;
          while (elapsed < pollIntervalMs) {
            await sleep(tickMs);
            elapsed += tickMs;
            if (launchAbortRef.current) {
              await abandonLaunch("launch cancelled");
              return;
            }
            // Sync ad-action responses from sessionRef into the local tracking variable
            // so shouldUseQueueAdPolling sees the updated adState immediately.
            const refSession = sessionRef.current;
            if (refSession && refSession.sessionId === latestSession.sessionId) {
              latestSession = mergePolledSessionState(latestSession, refSession);
            }
            // Break out of the sleep early when ads are no longer required.
            if (!shouldUseQueueAdPolling(latestSession, subscriptionInfo, authSession)) {
              break;
            }
          }
        } else {
          await sleep(pollIntervalMs);
        }

        if (shouldUseQueueAdPolling(latestSession, subscriptionInfo, authSession) && queueAdPlaybackRef.current) {
          const graceDeadline = Date.now() + 5000;
          while (queueAdPlaybackRef.current && Date.now() < graceDeadline) {
            await sleep(200);
            if (launchAbortRef.current) {
              return;
            }
          }
        }

        if (launchAbortRef.current) {
          await abandonLaunch("launch cancelled");
          return;
        }

        let polled: SessionInfo;
        try {
          polled = await window.openNow.pollSession({
            token: token || undefined,
            streamingBaseUrl: newSession.streamingBaseUrl ?? effectiveStreamingBaseUrl,
            serverIp: newSession.serverIp,
            zone: newSession.zone,
            sessionId: newSession.sessionId,
            clientId: newSession.clientId,
            deviceId: newSession.deviceId,
            proxyUrl: sessionProxyUrl,
          });
        } catch (pollError) {
          const upstreamCode = (pollError as { upstreamCode?: number } | null)?.upstreamCode;
          const abandoned = upstreamCode === 69
            || upstreamCode === 71
            || /abandoned/i.test(pollError instanceof Error ? pollError.message : "");
          if (abandoned && autoRequeueCount < MAX_AUTO_REQUEUES && !launchAbortRef.current) {
            autoRequeueCount += 1;
            const nextBase = requeueBases.length > 1
              ? requeueBases[autoRequeueCount % requeueBases.length]
              : launchStreamingBaseUrl;
            console.warn(
              `[Launch] GFN released the queued session (code ${upstreamCode ?? "n/a"}); ` +
              `auto re-queue ${autoRequeueCount}/${MAX_AUTO_REQUEUES} via ${nextBase || "provider default"}`,
            );
            newSession = await window.openNow.createSession({
              ...createSessionInput,
              streamingBaseUrl: nextBase,
            });
            latestSession = newSession;
            setSession(newSession);
            setQueuePosition(newSession.queuePosition);
            isInQueueMode = isSessionInQueue(newSession);
            attempt = 0;
            continue;
          }
          throw pollError;
        }

        if (launchAbortRef.current) {
          return;
        }

        const mergedSession = mergePolledSessionState(latestSession, polled);
        latestSession = mergedSession;

        setSession(mergedSession);
        // A poll that omits queuePosition must not flash the UI back to
        // "calculating"; keep the last known position until the queue clears.
        // GFN's zone load balancer answers polls from rotating backends whose
        // queue views disagree (observed: 30 -> 12 -> 30 within seconds), so
        // within one queue session only ever show the lowest position seen -
        // an increasing number looks broken even though the queue is moving.
        // A re-queue resets via the setQueuePosition(newSession.queuePosition)
        // calls at launch/re-queue time.
        const polledPosition = mergedSession.queuePosition;
        if (typeof polledPosition === "number") {
          setQueuePosition((previous) =>
            typeof previous === "number" ? Math.min(previous, polledPosition) : polledPosition,
          );
        }

        // Check if queue just cleared so the loading UI can transition to setup mode.
        isInQueueMode = isSessionInQueue(mergedSession);

        console.log(
          `Poll attempt ${attempt}: status=${mergedSession.status}, seatSetupStep=${mergedSession.seatSetupStep ?? "n/a"}, queuePosition=${mergedSession.queuePosition ?? "n/a"}, serverIp=${mergedSession.serverIp}, queueMode=${isInQueueMode}, adsRequired=${isSessionAdsRequired(mergedSession.adState)}`,
        );

        if (isSessionReadyForConnect(mergedSession.status)) {
          finalSession = mergedSession;
          break;
        }

        // Update status based on session state
        if (isInQueueMode) {
          updateLoadingStep("queue");
        } else if (mergedSession.status === 1) {
          updateLoadingStep("setup");
        }

      }

      // finalSession is guaranteed to be set here (we only exit the loop via break when session is ready)

      setQueuePosition(undefined);
      updateLoadingStep("connecting");

      // Use finalSession (the status=2 poll result) as the authoritative source for
      // signaling coordinates — it carries the real server IP resolved at the moment
      // the rig became ready. sessionRef.current may still hold stale zone-LB data
      // from a prior React render cycle.
      const sessionToConnect = finalSession ?? sessionRef.current ?? newSession;
      console.log("Connecting signaling with:", {
        sessionId: sessionToConnect.sessionId,
        signalingServer: sessionToConnect.signalingServer,
        signalingUrl: sessionToConnect.signalingUrl,
        status: sessionToConnect.status,
      });

      await window.openNow.connectSignaling(buildSignalingConnectRequest(sessionToConnect));
    } catch (error) {
      if (launchAbortRef.current) {
        await abandonLaunch("launch cancelled");
        return;
      }
      console.error("Launch failed:", error);
      // The rig was already reserved when the failure happened (e.g. the
      // signaling handshake died). Nothing will ever claim it again, but it
      // still occupies one of the account's session slots until GeForce NOW
      // times it out — release it now so the retry is not refused with 3237093643
      // 「セッションの上限に達しました」.
      await abandonLaunch("launch failed");
      setLaunchError(toLaunchErrorState(t, error, loadingStep, launchGameContext));
      await disconnectSignalingControlled();
      clientRef.current?.dispose();
      clientRef.current = null;
      resetLaunchRuntime({ keepLaunchError: true, keepStreamingContext: true });
      void refreshNavbarActiveSession();
    } finally {
      launchInFlightRef.current = false;
    }
  }, [
    authSession,
    activeSessionProxyUrl,
    allKnownGames,
    buildCurrentStreamSettings,
    buildSignalingConnectRequest,
    claimAndConnectSession,
    effectiveStreamingBaseUrl,
    refreshNavbarActiveSession,
    releaseSessionSeat,
    resetSignalingRecoveryState,
    resetLaunchRuntime,
    resetStatsOverlayToPreference,
    resolveInstallToPlayStreamingBaseUrl,
    resolveSubscriptionInfoForLaunch,
    selectedProvider,
    settings.enablePersistingInGameSettings,
    settings.queueNotifications,
    streamStatus,
    t,
    variantByGameId,
    warmNativeStreamerForLaunch,
  ]);

  // Gate handler: shows queue server modal for FREE-tier users before launching
  const handleInitiatePlay = useCallback(async (game: GameInfo) => {
    const effectiveTier = normalizeMembershipTier(
      subscriptionInfo?.membershipTier ?? authSession?.user.membershipTier,
    );
    // Cards already refuse the click; this is the backstop for the paths that
    // bypass them (command palette, context menu). Nothing is
    // sent to the provider — the account cannot launch the title anyway.
    const access = resolveGameAccess(game, effectiveTier);
    if (isGameLockedForAccount(access)) {
      setCatalogActionNotice({
        tone: "warn",
        text: access.state === "tier-required"
          ? t("gameCard.tierRequiredHint", { tier: access.tierLabel ?? t("gameCard.tierRequiredFallback") })
          : t("gameCard.notOwnedHint"),
      });
      return;
    }
    // The queue-server picker is for the default routing: an alliance provider
    // or a non-NVIDIA account already streams from its own server, so asking
    // which NVIDIA queue zone to use would be a question with no effect.
    const launchBaseUrl = effectiveStreamingBaseUrl;
    const isFreeUser = effectiveTier === "FREE";
    const activeProvider = authSession?.provider ?? selectedProvider;
    const isNvidiaAccount = isNvidiaProvider(activeProvider);
    const isAllianceServer = isAllianceStreamingBaseUrl(launchBaseUrl);
    if (!isNvidiaAccount || isAllianceServer) {
      setQueueModalData(null);
      void handlePlayGame(game);
      return;
    }
    if (settings.hideServerSelector) {
      setQueueModalData(null);
      void handlePlayGame(game);
      return;
    }
    if (isFreeUser && streamStatus === "idle" && !launchInFlightRef.current) {
      try {
        const [queueResult, mappingResult] = await Promise.allSettled([
          window.openNow.fetchPrintedWasteQueue(),
          window.openNow.fetchPrintedWasteServerMapping(),
        ]);

        if (queueResult.status !== "fulfilled" || mappingResult.status !== "fulfilled") {
          console.warn(
            "[QueueServerSelect] PrintedWaste unavailable, skipping queue checks and launching with default routing.",
            {
              queueStatus: queueResult.status,
              mappingStatus: mappingResult.status,
            },
          );
          setQueueModalData(null);
          void handlePlayGame(game);
          return;
        }

        const queueData = queueResult.value;
        if (!queueData || Object.keys(queueData).length === 0) {
          setQueueModalData(null);
          void handlePlayGame(game);
          return;
        }

        if (!hasAnyEligiblePrintedWasteZone(queueData, mappingResult.value)) {
          console.warn(
            "[QueueServerSelect] No eligible non-nuked PrintedWaste zones available, skipping queue checks.",
          );
          setQueueModalData(null);
          void handlePlayGame(game);
          return;
        }

        setQueueModalData(queueData);
        setQueueModalGame(game);
      } catch (error) {
        console.warn("[QueueServerSelect] PrintedWaste queue checks failed, launching without modal.", error);
        setQueueModalData(null);
        void handlePlayGame(game);
      }
      return;
    }
    void handlePlayGame(game);
  }, [subscriptionInfo, authSession, selectedProvider, settings.hideServerSelector, streamStatus, handlePlayGame, effectiveStreamingBaseUrl, setCatalogActionNotice, t]);

  const handleQueueModalConfirm = useCallback((zoneUrl: string | null) => {
    const game = queueModalGame;
    setQueueModalGame(null);
    setQueueModalData(null);
    if (game) {
      void handlePlayGame(game, { streamingBaseUrl: zoneUrl ?? undefined });
    }
  }, [queueModalGame, handlePlayGame]);

  const handleQueueModalCancel = useCallback(() => {
    setQueueModalGame(null);
    setQueueModalData(null);
  }, []);

  const handleOpenStoreUrl = useCallback((url: string): void => {
    void window.openNow.openExternalUrl(url).catch((error) => {
      console.error("Failed to open Store URL:", error);
    });
  }, []);

  /**
   * Hand the player to the store page that sells this title.
   *
   * GeForce NOW is a streaming client, not a shop: NVIDIA does not sell the
   * games, each one settles in Steam/Epic/Ubisoft/…. The shell therefore cannot
   * take payment itself; what it can do — and what this does — is open the exact
   * product page for the selected store variant, so "buy it" is one click
   * instead of a search. Returns a promise so the caller can show a pending
   * state while the URL is resolved.
   */
  const handleBuyGame = useCallback(async (game: GameInfo, selectedVariantId?: string): Promise<void> => {
    const selectedVariant = getSelectedVariant(game, selectedVariantId ?? defaultVariantId(game));
    const localStoreUrl = selectedVariant?.storeUrl
      ?? game.variants.find((variant) => variant.storeUrl)?.storeUrl;
    if (localStoreUrl) {
      handleOpenStoreUrl(localStoreUrl);
      return;
    }

    const token = authSession?.tokens.idToken ?? authSession?.tokens.accessToken;
    if (!token) {
      setCatalogActionNotice({ tone: "warn", text: t("errors.markOwnedSignInRequired") });
      return;
    }

    try {
      const storeUrl = await window.openNow.resolveStoreUrl({
        token,
        providerStreamingBaseUrl: effectiveStreamingBaseUrl,
        proxyUrl: activeSessionProxyUrl,
        appIdOrUuid: game.uuid ?? game.id,
        variantId: selectedVariant?.id ?? selectedVariantId,
        store: selectedVariant?.store,
      });
      if (storeUrl) {
        handleOpenStoreUrl(storeUrl);
        return;
      }
      setCatalogActionNotice({ tone: "warn", text: t("errors.storeUrlUnavailable", { title: game.title }) });
    } catch (error) {
      console.error("Failed to resolve Store URL:", error);
      setCatalogActionNotice({ tone: "warn", text: t("errors.storeUrlUnavailable", { title: game.title }) });
    }
  }, [
    activeSessionProxyUrl,
    authSession,
    effectiveStreamingBaseUrl,
    handleOpenStoreUrl,
    setCatalogActionNotice,
    t,
  ]);

  useEffect(() => {
    if (!logoutConfirmOpen && !removeAccountConfirmOpen) return;

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        if (removeAccountConfirmOpen) {
          setRemoveAccountConfirmOpen(false);
          setAccountToRemove(null);
        } else if (logoutConfirmOpen) {
          setLogoutConfirmOpen(false);
        }
      }
      if (event.key === "Enter") {
        event.preventDefault();
        if (removeAccountConfirmOpen) {
          void confirmRemoveAccount();
        } else if (logoutConfirmOpen) {
          void confirmLogout();
        }
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";

    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      document.body.style.overflow = previousOverflow;
    };
  }, [confirmLogout, confirmRemoveAccount, logoutConfirmOpen, removeAccountConfirmOpen]);

  const logoutConfirmModal = logoutConfirmOpen && typeof document !== "undefined"
    ? createPortal(
        <div className="logout-confirm" role="dialog" aria-modal="true" aria-label={t("auth.accounts.logOutConfirmation")}>
          <button
            type="button"
            className="logout-confirm-backdrop"
            onClick={() => setLogoutConfirmOpen(false)}
            aria-label={t("auth.accounts.cancelLogOut")}
          />
          <div className="logout-confirm-card">
            <div className="logout-confirm-kicker">{t("auth.accounts.kicker")}</div>
            <h3 className="logout-confirm-title">{t("auth.accounts.signOutAllTitle")}</h3>
            <p className="logout-confirm-text">
              {t("auth.accounts.signOutAllDescription")}
            </p>
            <p className="logout-confirm-subtext">
              {t("auth.accounts.signOutAllSubtext")}
            </p>
            <div className="logout-confirm-actions">
              <button
                type="button"
                className="logout-confirm-btn logout-confirm-btn-cancel"
                onClick={() => setLogoutConfirmOpen(false)}
              >
                {t("auth.accounts.staySignedIn")}
              </button>
              <button
                type="button"
                className="logout-confirm-btn logout-confirm-btn-confirm"
                onClick={() => {
                  void confirmLogout();
                }}
              >
                {t("auth.accounts.signOutAll")}
              </button>
            </div>
            <div className="logout-confirm-hint">
              <kbd>Enter</kbd> {t("app.actions.confirm")} · <kbd>Esc</kbd> {t("app.actions.cancel")}
            </div>
          </div>
        </div>,
        document.body,
      )
    : null;

  const removeAccountConfirmModal = removeAccountConfirmOpen && typeof document !== "undefined"
    ? createPortal(
        <div className="logout-confirm" role="dialog" aria-modal="true" aria-label={t("auth.accounts.removeAccountConfirmation")}>
          <button
            type="button"
            className="logout-confirm-backdrop"
            onClick={() => {
              setRemoveAccountConfirmOpen(false);
              setAccountToRemove(null);
            }}
            aria-label={t("auth.accounts.cancelAccountRemoval")}
          />
          <div className="logout-confirm-card">
            <div className="logout-confirm-kicker">{t("auth.accounts.kicker")}</div>
            <h3 className="logout-confirm-title">{t("auth.accounts.removeAccountTitle")}</h3>
            <p className="logout-confirm-text">
              {t("auth.accounts.removeAccountDescription", { name: accountToRemoveDisplayName })}
            </p>
            <p className="logout-confirm-subtext">
              {t("auth.accounts.removeAccountSubtext")}
            </p>
            <div className="logout-confirm-actions">
              <button
                type="button"
                className="logout-confirm-btn logout-confirm-btn-cancel"
                onClick={() => {
                  setRemoveAccountConfirmOpen(false);
                  setAccountToRemove(null);
                }}
              >
                {t("app.actions.cancel")}
              </button>
              <button
                type="button"
                className="logout-confirm-btn logout-confirm-btn-confirm"
                onClick={() => {
                  void confirmRemoveAccount();
                }}
              >
                {t("app.actions.remove")}
              </button>
            </div>
            <div className="logout-confirm-hint">
              <kbd>Enter</kbd> {t("app.actions.confirm")} · <kbd>Esc</kbd> {t("app.actions.cancel")}
            </div>
          </div>
        </div>,
        document.body,
      )
    : null;

  const handleResumeFromNavbar = useCallback(async () => {
    if (
      !selectedProvider
      || !navbarActiveSession
      || isResumingNavbarSession
      || isTerminatingNavbarSession
      || navbarSessionActionInFlightRef.current
    ) {
      return;
    }
    if (launchInFlightRef.current || streamStatus !== "idle") {
      return;
    }

    navbarSessionActionInFlightRef.current = "resume";
    launchInFlightRef.current = true;
    resetSignalingRecoveryState();
    setIsResumingNavbarSession(true);
    let loadingStep: StreamLoadingStatus = "setup";
    const updateLoadingStep = (next: StreamLoadingStatus): void => {
      loadingStep = next;
      setStreamStatus(next);
    };

    setLaunchError(null);
    setQueuePosition(undefined);
    setSessionStartedAtMs(null);
    setRemoteStreamWarning(null);
    setLocalSessionTimerWarning(null);
    resetStatsOverlayToPreference();
    const matchedContext = findGameContextForSession(navbarActiveSession);
    let resumeGameContext: GameInfo | null = null;
    if (matchedContext) {
      resumeGameContext = matchedContext.game;
      setStreamingGame(matchedContext.game);
      setStreamingStore(matchedContext.variant?.store ?? null);
    } else {
      setStreamingStore(null);
    }
    updateLoadingStep("setup");

    try {
      signalingRecoveryRef.current.appId = navbarActiveSession.appId;
      await claimAndConnectSession(navbarActiveSession);
      setNavbarActiveSession(null);
    } catch (error) {
      console.error("Navbar resume failed:", error);
      setLaunchError(toLaunchErrorState(t, error, loadingStep, resumeGameContext));
      await disconnectSignalingControlled();
      clientRef.current?.dispose();
      clientRef.current = null;
      resetLaunchRuntime({ keepLaunchError: true });
      void refreshNavbarActiveSession();
    } finally {
      navbarSessionActionInFlightRef.current = null;
      launchInFlightRef.current = false;
      setIsResumingNavbarSession(false);
    }
  }, [
    claimAndConnectSession,
    isTerminatingNavbarSession,
    isResumingNavbarSession,
    navbarActiveSession,
    findGameContextForSession,
    refreshNavbarActiveSession,
    resetSignalingRecoveryState,
    resetLaunchRuntime,
    resetStatsOverlayToPreference,
    selectedProvider,
    streamStatus,
    t,
  ]);

  const handleTerminateNavbarSession = useCallback(async () => {
    if (
      !navbarActiveSession
      || isResumingNavbarSession
      || isTerminatingNavbarSession
      || navbarSessionActionInFlightRef.current
    ) {
      return;
    }
    if (launchInFlightRef.current || streamStatus !== "idle") {
      return;
    }

    const activeSessionTitle = gameTitleByAppId.get(navbarActiveSession.appId)?.trim() || t("session.thisSession");
    if (!window.confirm(t("session.terminateConfirmation", { title: activeSessionTitle }))) {
      return;
    }

    navbarSessionActionInFlightRef.current = "terminate";
    setIsTerminatingNavbarSession(true);
    try {
      await stopSessionByTarget({
        sessionId: navbarActiveSession.sessionId,
        zone: "",
        streamingBaseUrl: navbarActiveSession.streamingBaseUrl ?? (effectiveStreamingBaseUrl || undefined),
        serverIp: navbarActiveSession.serverIp,
      });
      setNavbarActiveSession(null);
    } catch (error) {
      // A refused DELETE leaves the seat counting against the session limit,
      // so remember it: the next launch retries, and if it still cannot be
      // released the card goes away instead of reporting a session that the
      // visitor already terminated.
      console.error("Navbar terminate failed:", error);
      rememberPendingSessionRelease({
        sessionId: navbarActiveSession.sessionId,
        streamingBaseUrl: navbarActiveSession.streamingBaseUrl ?? (effectiveStreamingBaseUrl || undefined),
        zone: "",
        serverIp: navbarActiveSession.serverIp,
      });
      setNavbarActiveSession(null);
    } finally {
      navbarSessionActionInFlightRef.current = null;
      setIsTerminatingNavbarSession(false);
      void refreshNavbarActiveSession();
    }
  }, [
    effectiveStreamingBaseUrl,
    gameTitleByAppId,
    isResumingNavbarSession,
    isTerminatingNavbarSession,
    navbarActiveSession,
    refreshNavbarActiveSession,
    rememberPendingSessionRelease,
    stopSessionByTarget,
    streamStatus,
    t,
  ]);

  // Stop stream handler
  const handleStopStream = useCallback(async () => {
    try {
      resolveExitPrompt(false);
      const status = streamStatusRef.current;
      if (status !== "idle" && status !== "streaming") {
        launchAbortRef.current = true;
      }
      markExplicitSignalingShutdown();
      await disconnectSignalingControlled();

      const current = sessionRef.current;
      if (current) {
        // Cancelling mid-queue: the rig seat exists from the moment
        // POST /v2/session answered, so remember how to reach it. A stop that
        // loses the race with a still-in-flight create leaves nothing in
        // sessionRef, and one that the edge refuses throws — both cases are
        // replayed by flushPendingSessionReleases, otherwise the seat keeps
        // counting toward the limit and the *next* launch is refused with
        // 「セッションの上限に達しました」.
        const releaseTarget = {
          sessionId: current.sessionId,
          streamingBaseUrl: current.streamingBaseUrl,
          serverIp: current.serverIp,
          zone: current.zone,
          clientId: current.clientId,
          deviceId: current.deviceId,
        };
        try {
          await stopSessionByTarget(releaseTarget);
        } catch (stopError) {
          console.warn("Stop failed; the session will be released before the next launch:", stopError);
          rememberPendingSessionRelease(releaseTarget);
        }
      }

      clientRef.current?.dispose();
      clientRef.current = null;
      setNavbarActiveSession(null);
      if (streamingGame) endPlaytimeSession(streamingGame.id);
      resetLaunchRuntime();
      void refreshNavbarActiveSession();
    } catch (error) {
      console.error("Stop failed:", error);
    }
  }, [endPlaytimeSession, markExplicitSignalingShutdown, refreshNavbarActiveSession, rememberPendingSessionRelease, resetLaunchRuntime, resolveExitPrompt, stopSessionByTarget, streamingGame]);

  const handleDismissLaunchError = useCallback(async () => {
    markExplicitSignalingShutdown();
    await disconnectSignalingControlled();
    clientRef.current?.dispose();
    clientRef.current = null;
    resetLaunchRuntime();
    void refreshNavbarActiveSession();
  }, [markExplicitSignalingShutdown, refreshNavbarActiveSession, resetLaunchRuntime]);

  const handleLaunchErrorAction = useCallback((): void => {
    if (launchError?.action !== "persistent-storage-settings") return;
    void (async () => {
      try {
        await handleDismissLaunchError();
      } finally {
        setSettingsFocusSection("account");
        if (currentPage !== "settings") {
          setPageBeforeSettings(currentPage);
        }
        setCurrentPage("settings");
      }
    })();
  }, [currentPage, handleDismissLaunchError, launchError?.action]);

  const releasePointerLockIfNeeded = useCallback(async () => {
    if (document.pointerLockElement) {
      clientRef.current?.suppressNextSyntheticEscapeOnPointerLockLoss();
      document.exitPointerLock();
      await sleep(75);
    }
  }, []);

  const handlePromptedStopStream = useCallback(async () => {
    if (streamStatus === "idle") {
      return;
    }

    await releasePointerLockIfNeeded();

    const loadingPhases: StreamStatus[] = ["queue", "setup", "starting", "connecting"];
    if (loadingPhases.includes(streamStatus)) {
      launchAbortRef.current = true;
      await handleStopStream();
      return;
    }

    const gameName = (streamingGame?.title || t("session.thisGame")).trim();
    const shouldExit = await requestExitPrompt(gameName);
    if (!shouldExit) {
      return;
    }

    await handleStopStream();
  }, [handleStopStream, releasePointerLockIfNeeded, requestExitPrompt, streamStatus, streamingGame?.title, t]);

  const handleStreamShortcutAction = useCallback((action: NativeStreamerShortcutAction): void => {
    switch (action) {
      case "toggleStats":
        setShowStatsOverlay((prev) => !prev);
        return;
      case "togglePointerLock":
        if (nativeStreamingRef.current) {
          // Native streamer toggles OS input capture locally in the renderer window.
          return;
        }
        {
          const targetVideo = videoRef.current;
          if (streamStatus === "streaming" && targetVideo) {
            if (document.pointerLockElement === targetVideo) {
              clientRef.current?.suppressNextSyntheticEscapeOnPointerLockLoss();
              document.exitPointerLock();
            } else {
              void requestPointerLockCapture(targetVideo);
            }
          }
        }
        return;
      case "toggleFullscreen":
        if (streamStatus === "connecting" || streamStatus === "streaming") {
          void toggleSessionFullscreen();
        }
        return;
      case "stopStream":
        void handlePromptedStopStream();
        return;
      case "toggleAntiAfk":
        if (streamStatus === "streaming") {
          setAntiAfkEnabled((prev) => !prev);
          setAntiAfkAckNonce((n) => n + 1);
        }
        return;
      case "toggleMicrophone":
        if (streamStatus === "streaming") {
          clientRef.current?.toggleMicrophone();
        }
        return;
      case "screenshot":
      case "toggleRecording":
        if (streamStatus === "streaming" && !nativeStreamingRef.current) {
          dispatchStreamShortcutAction(action);
        }
        return;
    }
  }, [handlePromptedStopStream, requestPointerLockCapture, streamStatus, toggleSessionFullscreen]);

  useEffect(() => {
    handleStreamShortcutActionRef.current = handleStreamShortcutAction;
  }, [handleStreamShortcutAction]);

  // Keyboard shortcuts
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      // The command palette shortcut must work from any focus position,
      // including search fields, so it is checked before the typing guard.
      if (isCommandPaletteShortcut(e)) {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        if (streamStatus === "idle" || Boolean(sessionRef.current)) {
          setCommandPaletteOpen(true);
        }
        return;
      }
      if (commandPaletteOpen) {
        // The palette owns its own keys (arrows, Enter, Escape).
        return;
      }

      const target = e.target as HTMLElement | null;
      const isTyping = !!target && (
        target.tagName === "INPUT" ||
        target.tagName === "TEXTAREA" ||
        target.isContentEditable
      );
      if (isTyping) {
        return;
      }

      // "?" opens the shortcut sheet from the desktop chrome's hint bar. It is
      // checked after the typing guard so a literal "?" in a search box still
      // types a question mark.
      // Only outside a stream: while playing, "?" must reach the game.
      if (e.key === "?" && !e.ctrlKey && !e.metaKey && !e.altKey && streamStatus === "idle") {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        setShortcutsOpen((open) => !open);
        return;
      }

      if (exitPrompt.open) {
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          e.stopImmediatePropagation();
          handleExitPromptCancel();
        } else if (e.key === "Enter") {
          e.preventDefault();
          e.stopPropagation();
          e.stopImmediatePropagation();
          handleExitPromptConfirm();
        }
        return;
      }

      const isPasteShortcut = e.key.toLowerCase() === "v" && !e.altKey && !e.shiftKey && (e.ctrlKey || (isMac && e.metaKey));
      if (streamStatus === "streaming" && isPasteShortcut) {
        // Always stop local/browser paste behavior while streaming.
        // If clipboard paste is enabled, send clipboard text into the stream.
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();

        if (settings.clipboardPaste) {
          void (async () => {
            await sendStreamClipboardPaste(clientRef.current);
          })();
        }
        return;
      }

      if (isShortcutMatch(e, shortcuts.toggleStats)) {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        handleStreamShortcutAction("toggleStats");
        return;
      }

      if (isShortcutMatch(e, shortcuts.togglePointerLock)) {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        handleStreamShortcutAction("togglePointerLock");
        return;
      }

      if (isShortcutMatch(e, shortcuts.toggleFullscreen)) {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        if (streamStatus === "connecting" || streamStatus === "streaming") {
          void toggleSessionFullscreen();
        }
        return;
      }

      if (isShortcutMatch(e, shortcuts.stopStream)) {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        void handlePromptedStopStream();
        return;
      }

      if (isShortcutMatch(e, shortcuts.toggleAntiAfk)) {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        if (streamStatus === "streaming") {
          setAntiAfkEnabled((prev) => !prev);
          setAntiAfkAckNonce((n) => n + 1);
        }
        return;
      }

      if (isShortcutMatch(e, shortcuts.toggleMicrophone)) {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        if (streamStatus === "streaming") {
          clientRef.current?.toggleMicrophone();
        }
      }
    };

    // Use capture phase so app shortcuts run before stream input capture listeners.
    window.addEventListener("keydown", handleKeyDown, true);
    return () => window.removeEventListener("keydown", handleKeyDown, true);
  }, [
    commandPaletteOpen,
    exitPrompt.open,
    handleExitPromptCancel,
    handleExitPromptConfirm,
    handlePromptedStopStream,
    requestPointerLockCapture,
    settings.clipboardPaste,
    shortcuts,
    streamStatus,
    toggleSessionFullscreen,
  ]);

  /**
   * Entitlement for every known game. GeForce NOW lists titles the account
   * cannot launch — a store entry that was never bought, or one that needs a
   * higher membership tier (`minimumMembershipTierLabel`). The desktop build
   * keeps them visible and labels them; on the web the card, the hero, the
   * details modal and the launch guard all read this one map.
   */
  const accountTierForAccess = useMemo(
    () => normalizeMembershipTier(subscriptionInfo?.membershipTier ?? authSession?.user.membershipTier),
    [authSession?.user.membershipTier, subscriptionInfo?.membershipTier],
  );
  const gameAccess = useMemo(
    () => buildGameAccessMap(allKnownGames, accountTierForAccess),
    [accountTierForAccess, allKnownGames],
  );
  // Store lists drop the locked entries when the player asked for that in
  // settings › game; the Library keeps them (they are owned, and the tier gate
  // is a plan problem the card explains).
  const filteredGames = useMemo(() => {
    if (games.length === 0) return games;
    // Hidden titles never reach the store grid; the Library's "Hidden" chip is
    // where they come back. Filtering here rather than only inside HomePage
    // keeps arrow-key navigation on exactly the cards that are rendered.
    const visible = games.filter((game) => !settings.hiddenGameIds.includes(game.id));
    if (!settings.hideUnplayableGames) return visible;
    return visible.filter((game) => {
      const access = gameAccess.get(game.id);
      return !access || !isGameLockedForAccount(access);
    });
  }, [gameAccess, games, settings.hideUnplayableGames, settings.hiddenGameIds]);

  const filteredLibraryGames = useMemo(() => {
    const query = searchQuery.trim();
    const searched = query ? libraryGames.filter((game) => matchesGameSearch(game, query)) : libraryGames;
    return sortLibraryGames(
      searched,
      catalogSelectedSortId === "relevance" ? "last_played" : catalogSelectedSortId,
      playtime,
    );
  }, [libraryGames, searchQuery, catalogSelectedSortId, playtime]);

  const activeSessionAppIds = useMemo(
    () => (navbarActiveSession ? [navbarActiveSession.appId] : []),
    [navbarActiveSession?.appId],
  );

  /**
   * Home's retry button for the empty-shelf state: re-runs the same
   * session-wide load a sign-in performs, so one click restores catalogue,
   * hero and library together.
   */
  const handleRetryCatalogLoad = useCallback((): void => {
    if (!authSession) return;
    void catalogOpsRef.current.loadSessionRuntimeData(authSession);
  }, [authSession]);

  useEffect(() => {
    if (!authSession) return;
    let cancelled = false;
    void window.openNow.getAccessStatus().then((status) => {
      if (!cancelled) setSiteAccessLocked(status.required);
    }).catch(() => {
      if (!cancelled) setSiteAccessLocked(false);
    });
    return () => { cancelled = true; };
  }, [authSession]);

  /**
   * 解除クッキーを捨ててパスワード画面に戻す。以降のリクエストはサーバーの
   * ゲートで 401 になるので、そのままリロードしてロック画面を出し直す。
   */
  const handleLockSite = useCallback((): void => {
    void window.openNow.lockSiteAccess()
      .catch((error) => console.warn("Failed to lock site access:", error))
      .finally(() => {
        // `replace` で戻るボタンの履歴を残さない（ロック画面からアプリの
        // キャッシュに戻れてしまわないように）。
        window.location.replace("/");
      });
  }, []);

  const activeSessionGameTitle = useMemo(() => {
    if (!navbarActiveSession) return null;
    const mappedTitle = gameTitleByAppId.get(navbarActiveSession.appId);
    if (mappedTitle) {
      return mappedTitle;
    }
    if (session?.sessionId === navbarActiveSession.sessionId && streamingGame?.title) {
      return streamingGame.title;
    }
    return null;
  }, [gameTitleByAppId, navbarActiveSession, session?.sessionId, streamingGame?.title]);

  const navigateControllerPage = useCallback((direction: -1 | 1): void => {
    const pages: AppPage[] = ["library", "home", "settings"];
    const currentIndex = Math.max(0, pages.indexOf(currentPage));
    const nextIndex = (currentIndex + direction + pages.length) % pages.length;
    const nextPage = pages[nextIndex];
    if (nextPage === "settings" && currentPage !== "settings") {
      setPageBeforeSettings(currentPage);
    }
    setCurrentPage(nextPage);
  }, [currentPage]);

  const handleNavigate = useCallback((page: AppPage): void => {
    if (page === "settings" && currentPage !== "settings") {
      setPageBeforeSettings(currentPage);
    }
    setCurrentPage(page);
  }, [currentPage]);

  const handleCloseSettings = useCallback((): void => {
    setSettingsFocusSection(undefined);
    setCurrentPage(pageBeforeSettings);
  }, [pageBeforeSettings]);

  // Command palette: available on every catalog page, never inside a launch
  // overlay or the login screen (both render an early return above).
  const commandPalettePages = useMemo(
    () => ["home", "library", "captures", "friends", "wifi", "settings"] as const,
    [],
  );
  /**
   * Arrow keys walk the visible grid and keep the highlighted card on screen.
   *
   * The shelf rows already do this with a gamepad; a keyboard visitor had no
   * way to move the selection at all. Keys owned by something else (a search
   * box, an open dialog, a stream) are left alone, and the selection is only
   * scrolled into view — Enter still runs whatever has focus, so this never
   * launches a game on its own.
   */
  useEffect(() => {
    if (streamStatus !== "idle" || exitPrompt.open || commandPaletteOpen || shortcutsOpen) return undefined;
    if (currentPage !== "home" && currentPage !== "library") return undefined;

    const visibleGames = currentPage === "home" ? filteredGames : filteredLibraryGames;

    const handleArrowNavigation = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
      const arrow = arrowKeyOf(event);
      if (!arrow || isTypingTarget(event.target)) return;
      if (visibleGames.length === 0) return;

      const pageRoot = document.querySelector(currentPage === "home" ? ".home-page" : ".library-page");
      const grid = pageRoot?.querySelector(".game-grid") ?? null;
      const columns = readGridColumns(grid);
      const currentIndex = visibleGames.findIndex((game) => game.id === selectedGameId);
      const nextIndex = nextGridIndex(currentIndex, arrow, visibleGames.length, columns);
      if (nextIndex === null) return;

      event.preventDefault();
      const nextGame = visibleGames[nextIndex];
      setSelectedGameId(nextGame.id);
      const card = grid?.querySelector<HTMLElement>(`[data-game-id="${nextGame.id}"]`);
      card?.scrollIntoView({ block: "nearest", inline: "nearest" });
    };

    window.addEventListener("keydown", handleArrowNavigation);
    return () => window.removeEventListener("keydown", handleArrowNavigation);
  }, [
    commandPaletteOpen,
    currentPage,
    exitPrompt.open,
    filteredGames,
    filteredLibraryGames,
    selectedGameId,
    setSelectedGameId,
    shortcutsOpen,
    streamStatus,
  ]);

  const commandPaletteContext = useMemo(() => ({
    // Hidden games stay out of the palette, like the desktop shell; the Library's
    // "Hidden" chip is where they can be restored.
    games: allKnownGames.filter((game) => !settings.hiddenGameIds.includes(game.id)),
    playtime,
    favoriteIds: settings.favoriteGameIds,
    canStream: streamStatus === "connecting" || streamStatus === "streaming",
    isStreaming: streamStatus === "streaming",
    pages: commandPalettePages,
    // Locked entries stay listed (running one explains the lock) but their hint
    // says "not owned" instead of the usual play line.
    lockedGameIds: [...gameAccess.entries()]
      .filter(([, access]) => isGameLockedForAccount(access))
      .map(([id]) => id),
  }), [
    allKnownGames,
    commandPalettePages,
    gameAccess,
    playtime,
    settings.favoriteGameIds,
    settings.hiddenGameIds,
    streamStatus,
  ]);

  const handleRunCommandPaletteEntry = useCallback((entry: CommandPaletteEntry): void => {
    if (entry.kind === "page") {
      const page = entry.id.slice("page:".length) as AppPage;
      handleNavigate(page);
      return;
    }
    if (entry.kind === "game") {
      const gameId = entry.id.slice("game:".length);
      const game = allKnownGames.find((candidate) => candidate.id === gameId);
      if (!game) return;
      setSelectedGameId(game.id);
      void handleInitiatePlay(game);
      return;
    }
    if (entry.kind === "action") {
      if (entry.id === "action:resumePointerLock") {
        handleRequestPointerLock();
      }
      return;
    }
    // Stream commands map onto the same actions the in-stream shortcuts use,
    // so the palette can never drift from keyboard behavior.
    const command = entry.id.slice("stream:".length);
    switch (command) {
      case "toggleStats":
        handleStreamShortcutAction("toggleStats");
        return;
      case "toggleMicrophone":
        handleStreamShortcutAction("toggleMicrophone");
        return;
      case "toggleFullscreen":
        handleStreamShortcutAction("toggleFullscreen");
        return;
      case "toggleAntiAfk":
        handleStreamShortcutAction("toggleAntiAfk");
        return;
      case "stop":
        void handlePromptedStopStream();
        return;
      default:
        return;
    }
  }, [
    allKnownGames,
    handleInitiatePlay,
    handleNavigate,
    handlePromptedStopStream,
    handleRequestPointerLock,
    handleStreamShortcutAction,
  ]);

  // While the palette is open the remote game must not receive the keys the
  // visitor types into it. GfnWebRtcClient exposes `inputPaused` for exactly
  // this overlay case, so we borrow it and restore whatever it was before.
  useEffect(() => {
    if (commandPaletteOpen) {
      const client = clientRef.current;
      // Opening the palette on a catalog page has no client; nothing to pause.
      if (!client || streamInputPausedForPaletteRef.current !== null) return undefined;
      streamInputPausedForPaletteRef.current = { wasPaused: client.inputPaused };
      client.inputPaused = true;
      return undefined;
    }
    // Clear the saved state even when the client is already gone (running the
    // "stop stream" command closes the palette and disposes the client in the
    // same tick). Keeping the stale entry would make the next session skip the
    // pause entirely, leaking every keystroke into the remote game.
    const previous = streamInputPausedForPaletteRef.current;
    streamInputPausedForPaletteRef.current = null;
    const client = clientRef.current;
    if (previous && client) {
      client.inputPaused = previous.wasPaused;
    }
    return undefined;
  }, [commandPaletteOpen]);

  const handleOpenWhatsNew = useCallback((): void => {
    // Fetch current-version highlights and open modal in manual mode (no auto-ack)
    void window.openNow.getReleaseHighlights()
      .then((payload) => {
        setReleaseHighlightsPayload(payload);
      })
      .catch((error) => {
        console.warn("[App] Failed to fetch release highlights:", error);
      });
  }, []);

  // Restore every persisted preference. The reset writes the defaults to
  // storage and hands them back, so the in-memory state can adopt them without
  // a reload (a reload would also drop an in-progress stream).
  const handleResetSettings = useCallback(async (): Promise<boolean> => {
    try {
      const restored = await window.openNow.resetSettings();
      setSettings(restored);
      setShowStatsOverlay(restored.showStatsOnLaunch);
      return true;
    } catch (error) {
      console.warn("[App] Failed to reset settings:", error);
      return false;
    }
  }, []);

  // Apply a restored settings backup. Same path as a single setting change so
  // storage, the in-memory state and the dependent UI (stats overlay) all move
  // together; a full reload would drop an in-progress stream.
  const handleRestoreSettingsBackup = useCallback((restored: Settings): void => {
    setSettings(restored);
    setShowStatsOverlay(restored.showStatsOnLaunch);
  }, []);

  const handleDismissReleaseHighlights = useCallback((): void => {
    setReleaseHighlightsPayload(null);
  }, []);

  const handleSettingsExitComplete = useCallback((): void => {
    setSettingsMounted(false);
  }, []);

  useEffect(() => {
    if (currentPage === "settings") {
      setSettingsMounted(true);
    }
  }, [currentPage]);

  const mainPage: AppPage = currentPage === "settings" ? pageBeforeSettings : currentPage;

  // Show login screen if not authenticated
  if (!authSession) {
    return (
      <>
        <LoginScreen
          providers={providers}
          selectedProviderId={providerIdpId}
          onProviderChange={setProviderIdpId}
          onQrLogin={handleQrLogin}
          onCancelQrLogin={handleCancelQrLogin}
          isLoading={isLoggingIn}
          error={loginError}
          isInitializing={isInitializing}
          statusMessage={startupStatusMessage}
          qrLoginChallenge={qrLoginChallenge}
          qrRenewalsUsed={qrRenewalsUsed}
          isQrLoginPending={activeLoginMode === "qr" && !qrLoginChallenge}
        />
        {releaseHighlightsPayload && (
          <ReleaseHighlightsModal
            payload={releaseHighlightsPayload}
            version={releaseHighlightsPayload.version}
            onDismiss={handleDismissReleaseHighlights}
          />
        )}
      </>
    );
  }

  // Rendered in both shells (catalog and stream) so Ctrl/⌘+K works mid-session.
  const commandPaletteElement = (
    <CommandPalette
      open={commandPaletteOpen}
      onClose={() => setCommandPaletteOpen(false)}
      context={commandPaletteContext}
      onRun={handleRunCommandPaletteEntry}
    />
  );

  const showLaunchOverlay = streamStatus !== "idle" || launchError !== null;
  const hasActiveStreamView = streamStatus !== "idle";
  const showLaunchErrorOverlay = launchError !== null;
  const showDesktopLaunchLoading = showLaunchErrorOverlay || (streamStatus !== "idle" && !streamRevealComplete);
  // Show stream lifecycle (waiting/connecting/streaming/failure)
  if (showLaunchOverlay) {
    const loadingStatus = launchError
      ? launchError.stage
      : streamStatus === "streaming"
        ? "connecting"
        : toLoadingStatus(streamStatus);
    return (
      <>
        {hasActiveStreamView && (
          <StreamView
            videoRef={videoRef}
            audioRef={audioRef}
            touchGamepadEnabled={
              touchGamepadAvailable && (interaction.gamepad || settings.touchGamepadEnabled)
            }
            onVirtualGamepadFrame={handleVirtualGamepadFrame}
            onVirtualGamepadRelease={handleVirtualGamepadRelease}
            diagnosticsStore={diagnosticsStore}
            showStats={showStatsOverlay}
            showNativeStats={settings.showNativeStreamerStats}
            nativeInputCaptureActive={nativeInputCaptureActive}
            gstreamerEnabled={settings.streamClientMode === "native"}
            nativeExternalRenderer={settings.nativeExternalRenderer}
            shortcuts={{
              toggleStats: formatShortcutForDisplay(settings.shortcutToggleStats, isMac),
              togglePointerLock: formatShortcutForDisplay(settings.shortcutTogglePointerLock, isMac),
              toggleFullscreen: formatShortcutForDisplay(settings.shortcutToggleFullscreen, isMac),
              stopStream: formatShortcutForDisplay(settings.shortcutStopStream, isMac),
              toggleAntiAfk: shortcuts.toggleAntiAfk.canonical,
              toggleMicrophone: formatShortcutForDisplay(settings.shortcutToggleMicrophone, isMac),
              screenshot: shortcuts.screenshot.canonical,
              recording: shortcuts.recording.canonical,
            }}
            hideStreamButtons={settings.hideStreamButtons}
            aiPlayerSlot={(
              <AiPlayerPanel
                gameTitle={streamingGame?.title ?? ""}
                sessionStartedAtMs={sessionStartedAtMs}
                sink={aiPlayerSink}
                actionNames={AI_PLAYER_ACTION_NAMES}
                captureFrame={aiPlayerCaptureFrame}
                enabled={isStreaming}
              />
            )}
            serverRegion={session?.serverIp}
            antiAfkEnabled={antiAfkEnabled}
            antiAfkAckNonce={antiAfkAckNonce}
            showAntiAfkIndicator={settings.showAntiAfkIndicator}
            exitPrompt={exitPrompt}
            sessionStartedAtMs={sessionStartedAtMs}
            sessionCounterEnabled={settings.sessionCounterEnabled}
            showSessionTimeRemainingInStatsOverlay={settings.showSessionTimeRemainingInStatsOverlay}
            sessionTimeRemainingSeconds={sessionTimeRemainingSeconds}
            sessionClockShowEveryMinutes={settings.sessionClockShowEveryMinutes}
            sessionClockShowDurationSeconds={settings.sessionClockShowDurationSeconds}
            streamWarning={streamWarning}
            isFullscreen={sessionFullscreen || !!document.fullscreenElement}
            isConnecting={streamStatus === "connecting"}
            isStreaming={isStreaming}
            recordingBitrateMbps={settings.recordingBitrateMbps}
            gameTitle={streamingGame?.title ?? t("app.labels.game")}
            platformStore={streamingStore ?? undefined}
            onToggleFullscreen={() => {
              void toggleSessionFullscreen();
            }}
            onConfirmExit={handleExitPromptConfirm}
            onCancelExit={handleExitPromptCancel}
            onEndSession={() => {
              void handlePromptedStopStream();
            }}
            onToggleMicrophone={() => {
              clientRef.current?.toggleMicrophone();
            }}
            mouseSensitivity={settings.mouseSensitivity}
            onMouseSensitivityChange={handleMouseSensitivityChange}
            mouseAcceleration={settings.mouseAcceleration}
            onMouseAccelerationChange={handleMouseAccelerationChange}
            microphoneMode={settings.microphoneMode}
            onMicrophoneModeChange={handleMicrophoneModeChange}
            onScreenshotShortcutChange={(value) => {
              void updateSetting("shortcutScreenshot", value);
            }}
            onRecordingShortcutChange={(value) => {
              void updateSetting("shortcutToggleRecording", value);
            }}
            onShowSessionTimeRemainingInStatsOverlayChange={(value) => {
              void updateSetting("showSessionTimeRemainingInStatsOverlay", value);
            }}
            subscriptionInfo={subscriptionInfo}
            micTrack={clientRef.current?.getMicTrack() ?? null}
            onRequestPointerLock={handleRequestPointerLock}
            onReleasePointerLock={() => {
              void releasePointerLockIfNeeded();
            }}
            onNativeInputPaused={setNativeInputPaused}
            allowEscapeToExitFullscreen={settings.allowEscapeToExitFullscreen}
            videoShader={settings.videoShader}
            onVideoShaderChange={handleVideoShaderChange}
          />
        )}
        {commandPaletteElement}
        <AnimatePresence>
          {showDesktopLaunchLoading && (
            <m.div
              key="stream-loading-transition"
              className={`stream-loading-transition${streamVideoReady && !launchError ? " stream-loading-transition--warping" : ""}`}
              initial={false}
              animate={streamVideoReady && !launchError
                ? { opacity: 0, scale: 1.025 }
                : { opacity: 1, scale: 1 }}
              exit={{ opacity: 0 }}
              transition={streamVideoReady && !launchError
                ? { duration: 0.62, ease: standardEase }
                : { duration: 0.16, ease: standardEase }}
            >
              <StreamLoading
                gameTitle={streamingGame?.title ?? t("app.labels.game")}
                gameCover={streamingGame?.imageUrl}
                platformStore={streamingStore ?? undefined}
                status={loadingStatus}
                queuePosition={queuePosition}
                adState={effectiveAdState}
                activeAd={activeQueueAd}
                activeAdMediaUrl={activeQueueAdMediaUrl}
                onAdPlaybackEvent={handleQueueAdPlaybackEvent}
                adPreviewRef={queueAdPreviewRef}
                error={
                  launchError
                    ? {
                        title: launchError.title,
                        description: launchError.description,
                        code: launchError.codeLabel,
                        actionLabel: launchError.actionLabel,
                      }
                    : undefined
                }
                onErrorAction={launchError?.action ? handleLaunchErrorAction : undefined}
                onCancel={() => {
                  if (launchError) {
                    void handleDismissLaunchError();
                    return;
                  }
                  void handlePromptedStopStream();
                }}
              />
            </m.div>
          )}
        </AnimatePresence>
      </>
    );
  }

  // Main app layout
  const showCatalogAtmosphere = currentPage === "home" || currentPage === "library";
  // Right-hand header status, mirroring the desktop chrome's "region · theme"
  // strip. The pack name is a product word and stays as-is.
  const headerRegionLabel = (() => {
    if (!settings.region) return t("settings.region.autoBest");
    return regions.find((region) => region.url === settings.region)?.name ?? t("settings.region.autoBest");
  })();
  const headerStatus = [headerRegionLabel, getThemePack(settings.themePack).name].join(" · ");
  // Shortcut sheet rows: the same bindings the app listens for, formatted for
  // the current platform (⌘ on macOS, Ctrl elsewhere).
  const shortcutRows: ShortcutRow[] = [
    { keys: "Ctrl/⌘ + K", label: t("shortcuts.commandPalette") },
    { keys: "/", label: t("shortcuts.search") },
    { keys: "?", label: t("shortcuts.thisSheet") },
    { keys: formatShortcutForDisplay(settings.shortcutToggleStats, isMac), label: t("stream.toggleStats") },
    { keys: formatShortcutForDisplay(settings.shortcutTogglePointerLock, isMac), label: t("stream.mouseLock") },
    { keys: formatShortcutForDisplay(settings.shortcutToggleFullscreen, isMac), label: t("shortcuts.fullscreen") },
    { keys: formatShortcutForDisplay(settings.shortcutToggleMicrophone, isMac), label: t("stream.toggleMicrophone") },
    { keys: formatShortcutForDisplay(settings.shortcutToggleAntiAfk, isMac), label: t("shortcuts.antiAfk") },
    { keys: formatShortcutForDisplay(settings.shortcutScreenshot, isMac), label: t("media.kindScreenshot") },
    { keys: formatShortcutForDisplay(settings.shortcutToggleRecording, isMac), label: t("stream.record") },
    { keys: formatShortcutForDisplay(settings.shortcutStopStream, isMac), label: t("stream.stopStream") },
  ];
  return (
    <div className={`app-container${effectiveControllerMode ? " app-container--controller" : " app-container--rail"}${showCatalogAtmosphere ? " app-container--atmosphere" : ""}`} style={getAppStyle(settings.posterSizeScale)}>
      {showCatalogAtmosphere && <LazyShaderAtmosphere variant="controller" className="catalog-atmosphere" />}
      <AnimatePresence>
        {startupRefreshNotice && (
          <m.div
            key="startup-refresh-notice"
            className={`auth-refresh-notice auth-refresh-notice--${startupRefreshNotice.tone}`}
            {...overlayMotion}
          >
            {startupRefreshNotice.text}
          </m.div>
        )}
      </AnimatePresence>
      <AnimatePresence>
        {catalogActionNotice && (
          <m.div
            key="catalog-action-notice"
            className={`auth-refresh-notice auth-refresh-notice--${catalogActionNotice.tone}`}
            {...overlayMotion}
          >
            {catalogActionNotice.text}
          </m.div>
        )}
      </AnimatePresence>
      {!effectiveControllerMode && (
        <AppRail
          currentPage={currentPage}
          onNavigate={handleNavigate}
          onOpenCommandPalette={() => setCommandPaletteOpen(true)}
          onOpenShortcuts={() => setShortcutsOpen(true)}
        />
      )}
      <Navbar
        currentPage={currentPage}
        onNavigate={handleNavigate}
        railNavigation={!effectiveControllerMode}
        pageTitle={
          currentPage === "library"
            ? t("navigation.library")
            : currentPage === "captures"
              ? t("navigation.captures")
              : currentPage === "friends"
                ? t("navigation.friends")
              : currentPage === "wifi"
                ? t("navigation.wifi")
              : currentPage === "settings"
                ? t("navigation.settings")
                : t("navigation.home")
        }
        pageMeta={currentPage === "library"
          ? t("library.gameCount", { count: libraryGames.length })
          : currentPage === "home"
            ? t("home.gamesAvailable", { count: catalogTotalCount })
            : undefined}
        headerSearchSlot={currentPage === "settings" ? undefined : (
          <AppHeaderSearch
            value={searchQuery}
            onChange={setSearchQuery}
            status={headerStatus}
          />
        )}
        user={authSession.user}
        subscription={subscriptionInfo}
        activeSession={navbarActiveSession}
        activeSessionGameTitle={activeSessionGameTitle}
        isResumingSession={isResumingNavbarSession}
        isTerminatingSession={isTerminatingNavbarSession}
        onResumeSession={() => {
          void handleResumeFromNavbar();
        }}
        onTerminateSession={() => {
          void handleTerminateNavbarSession();
        }}
        savedAccounts={savedAccounts}
        onSwitchAccount={handleSwitchAccount}
        onRemoveAccount={(userId) => {
          void handleRemoveAccount(userId);
        }}
        onAddAccount={handleAddAccount}
        onLogoutAll={handleLogout}
        onLockSite={siteAccessLocked ? handleLockSite : undefined}
        controllerMode={effectiveControllerMode}
      />

      <main className="main-content">
        <PageErrorBoundary label="main">
        <AnimatePresence mode="wait" initial={false}>
          <m.div
            key={mainPage}
            className="page-transition-surface"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={pageTransition}
          >
            {mainPage === "home" && (
              <HomePage
                games={filteredGames}
                searchQuery={searchQuery}
                onSearchChange={setSearchQuery}
                onPlayGame={handleInitiatePlay}
                favoriteGameIds={settings.favoriteGameIds}
                onToggleFavorite={handleToggleFavorite}
                isLoading={effectiveControllerMode ? isLoadingStorePanels : isLoadingCatalog}
                loadFailed={catalogError}
                onRetryLoad={handleRetryCatalogLoad}
                emptyBecauseLocked={games.length > 0 && filteredGames.length === 0}
                onOpenLockedGamesSetting={() => handleOpenSettingsSection("game")}
                selectedGameId={selectedGameId}
                onSelectGame={setSelectedGameId}
                selectedVariantByGameId={variantByGameId}
                onSelectGameVariant={handleSelectGameVariant}
                filterGroups={catalogFilterGroups}
                selectedFilterIds={catalogSelectedFilterIds}
                onToggleFilter={handleToggleCatalogFilter}
                onClearFilters={() => setCatalogSelectedFilterIds([])}
                sortOptions={catalogSortOptions}
                selectedSortId={catalogSelectedSortId}
                onSortChange={setCatalogSelectedSortId}
                totalCount={catalogTotalCount}
                supportedCount={catalogSupportedCount}
                controllerMode={effectiveControllerMode}
                storePanels={storePanels}
                storeHeroGames={featuredGames}
                isHeroPending={isLoadingFeaturedGames}
                activeSessionAppIds={activeSessionAppIds}
                onBuyGame={handleBuyGame}
                onMarkGameOwned={handleMarkGameOwned}
                markOwnedInFlightByVariantId={markOwnedInFlightByVariantId}
                onPreviousControllerPage={() => navigateControllerPage(-1)}
                onNextControllerPage={() => navigateControllerPage(1)}
                showInlineSearch={effectiveControllerMode}
                gameAccess={gameAccess}
                hideLockedGames={settings.hideUnplayableGames}
              />
            )}

            {mainPage === "captures" && (
              <PageErrorBoundary label="captures">
                <MediaPage />
              </PageErrorBoundary>
            )}

            {mainPage === "friends" && (
              <PageErrorBoundary label="friends">
                <FriendsPage onOpenControllerSettings={() => handleOpenSettingsSection("input")} />
              </PageErrorBoundary>
            )}

            {mainPage === "wifi" && (
              <PageErrorBoundary label="wifi">
                <WifiDiagnosticsPage onOpenStreamSettings={() => handleOpenSettingsSection("stream")} />
              </PageErrorBoundary>
            )}

            {mainPage === "library" && (
              <PageErrorBoundary label="library">
                <LibraryPage
                  games={filteredLibraryGames}
                  allGames={libraryGames}
                  playtimeData={playtime}
                  searchQuery={searchQuery}
                  onSearchChange={setSearchQuery}
                  onPlayGame={handleInitiatePlay}
                  favoriteGameIds={settings.favoriteGameIds}
                  onToggleFavorite={handleToggleFavorite}
                  isLoading={isLoadingLibrary}
                  selectedGameId={selectedGameId}
                  onSelectGame={setSelectedGameId}
                  selectedVariantByGameId={variantByGameId}
                  onSelectGameVariant={handleSelectGameVariant}
                  libraryCount={libraryGames.length}
                  sortOptions={catalogSortOptions.filter((option) => option.id !== "relevance")}
                  selectedSortId={catalogSelectedSortId === "relevance" ? "last_played" : catalogSelectedSortId}
                  onSortChange={setCatalogSelectedSortId}
                  controllerMode={effectiveControllerMode}
                  featuredGames={featuredGames.length > 0 ? featuredGames : games}
                  activeSessionAppIds={activeSessionAppIds}
                  onBuyGame={handleBuyGame}
                  onAddFreeGameToLibrary={handleMarkGameOwned}
                  onPreviousControllerPage={() => navigateControllerPage(-1)}
                  onNextControllerPage={() => navigateControllerPage(1)}
                  gameAccess={gameAccess}
                  showInlineSearch={effectiveControllerMode}
                  collections={collections}
                  activeCollectionId={activeCollectionId}
                  onSelectCollection={setActiveCollectionId}
                  onCreateCollection={() => setCollectionDialog({ mode: "create" })}
                  onRenameCollection={(collection) => setCollectionDialog({ mode: "rename", collection })}
                  onDeleteCollection={(collection) => setCollectionDialog({ mode: "delete", collection })}
                  onOpenGameMenu={handleOpenGameMenu}
                  hiddenGameIds={settings.hiddenGameIds}
                  onToggleHidden={handleToggleHidden}
                />
              </PageErrorBoundary>
            )}
          </m.div>
        </AnimatePresence>
        </PageErrorBoundary>
      </main>
      <SettingsModalHost
        open={currentPage === "settings"}
        onClose={handleCloseSettings}
        onExitComplete={handleSettingsExitComplete}
      >
        {settingsMounted && (
          <SettingsPage
            settings={settings}
            regions={regions}
            codecResults={codecResults}
            codecTesting={codecTesting}
            onRunCodecTest={runCodecTest}
            onSettingChange={updateSetting}
            onClose={handleCloseSettings}
            focusSection={settingsFocusSection}
            onOpenWhatsNew={handleOpenWhatsNew}
            streamDiagnostics={diagnosticsStoreRef.current}
            onResetSettings={handleResetSettings}
            onRestoreSettings={handleRestoreSettingsBackup}
            defaultSettings={WEB_DEFAULT_SETTINGS}
            accountLabel={authSession?.user?.email ?? authSession?.user?.userId}
            onOpenCaptures={handleOpenCapturesFromSettings}
          />
        )}
      </SettingsModalHost>
      {commandPaletteElement}
      <AnimatePresence>
        {shortcutsOpen && (
          <ShortcutsOverlay open onClose={() => setShortcutsOpen(false)} rows={shortcutRows} />
        )}
      </AnimatePresence>
      {gameMenu && (
        <GameContextMenu
          state={gameMenu}
          collections={collections}
          isFavorite={settings.favoriteGameIds.includes(gameMenu.game.id)}
          isHidden={settings.hiddenGameIds.includes(gameMenu.game.id)}
          onToggleHidden={() => {
            const target = gameMenu.game;
            setGameMenu(null);
            handleToggleHidden(target);
          }}
          onClose={() => setGameMenu(null)}
          onPlay={() => {
            const target = gameMenu.game;
            setGameMenu(null);
            void handleInitiatePlay(target);
          }}
          onDetails={() => {
            const target = gameMenu.game;
            setGameMenu(null);
            setSelectedGameId(target.id);
            setDetailsRequestGame(target);
          }}
          onToggleFavorite={() => {
            handleToggleFavorite(gameMenu.game);
          }}
          onToggleCollection={(collectionId) => {
            handleToggleGameInCollection(collectionId, gameMenu.game.id);
          }}
          onCreateCollection={() => {
            setCollectionDialog({ mode: "create", gameId: gameMenu.game.id });
            setGameMenu(null);
          }}
        />
      )}
      {detailsRequestGame && (
        <GameDetailsModal
          game={detailsRequestGame}
          isFavorite={settings.favoriteGameIds.includes(detailsRequestGame.id)}
          onToggleFavorite={() => handleToggleFavorite(detailsRequestGame)}
          onPlay={() => {
            const target = detailsRequestGame;
            setDetailsRequestGame(null);
            void handleInitiatePlay(target);
          }}
          onClose={() => setDetailsRequestGame(null)}
        />
      )}
      <AnimatePresence>
        {collectionDialog && (
          <CollectionDialog
            key={`${collectionDialog.mode}-${collectionDialog.collection?.id ?? "new"}`}
            mode={collectionDialog.mode}
            collections={collections}
            collection={collectionDialog.collection ?? null}
            onCancel={() => setCollectionDialog(null)}
            onSubmit={handleSubmitCollection}
          />
        )}
      </AnimatePresence>
      {logoutConfirmModal}
      {removeAccountConfirmModal}
      {queueModalGame && streamStatus === "idle" && (
        <QueueServerSelectModal
          game={queueModalGame}
          initialQueueData={queueModalData}
          onConfirm={handleQueueModalConfirm}
          onCancel={handleQueueModalCancel}
        />
      )}
      {releaseHighlightsPayload && (
        <ReleaseHighlightsModal
          payload={releaseHighlightsPayload}
          version={releaseHighlightsPayload.version}
          onDismiss={handleDismissReleaseHighlights}
        />
      )}
    </div>
  );
}
