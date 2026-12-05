import type { NativeCloudGsyncCapabilities } from "../cloudGsync";
import type {
  AuthDeviceLoginAttemptRequest,
  AuthDeviceLoginChallenge,
  AuthDeviceLoginPollRequest,
  AuthDeviceLoginPollResult,
  AuthDeviceLoginStartRequest,
  AuthLoginRequest,
  AuthSession,
  AuthSessionRequest,
  AuthSessionResult,
  LoginProvider,
  SavedAccount,
} from "./auth";
import type {
  CatalogBrowseRequest,
  CatalogBrowseResult,
  GameInfo,
  GamePanelResult,
  GamesFetchRequest,
  MarkGameOwnedRequest,
  MarkGameOwnedResult,
  PingResult,
  RegionsFetchRequest,
  ResolveLaunchIdRequest,
  ResolveStoreUrlRequest,
  StreamRegion,
  SubscriptionFetchRequest,
} from "./catalog";
import type { MicrophonePermissionResult, Settings } from "./settings";
import type {
  ActiveSessionInfo,
  SessionAdReportRequest,
  SessionClaimRequest,
  SessionConflictChoice,
  SessionCreateRequest,
  SessionInfo,
  SessionPollRequest,
  SessionStopRequest,
} from "./session";
import type {
  IceCandidatePayload,
  KeyframeRequest,
  MainToRendererSignalingEvent,
  NativeInputPacket,
  NativeRenderSurfaceUpdate,
  NativeStreamerShortcutBindings,
  SendAnswerRequest,
  SignalingConnectRequest,
} from "./signaling";
import type { NativeStreamerStatus } from "./nativeStreamer";
import type { SubscriptionInfo } from "./subscription";
import type { ReleaseHighlightsPayload } from "./updater";
import type {
  MediaListingResult,
  RecordingAbortRequest,
  RecordingBeginRequest,
  RecordingBeginResult,
  RecordingChunkRequest,
  RecordingDeleteRequest,
  RecordingEntry,
  RecordingFinishRequest,
  ScreenshotDeleteRequest,
  ScreenshotEntry,
  ScreenshotSaveAsRequest,
  ScreenshotSaveAsResult,
  ScreenshotSaveRequest,
} from "./media";
import type { PrintedWasteQueueData, PrintedWasteServerMapping } from "./printedWaste";

export interface OpenNowApi {
  getAuthSession(input?: AuthSessionRequest): Promise<AuthSessionResult>;
  getLoginProviders(): Promise<LoginProvider[]>;
  getRegions(input?: RegionsFetchRequest): Promise<StreamRegion[]>;
  login(input: AuthLoginRequest): Promise<AuthSession>;
  startDeviceLogin(input: AuthDeviceLoginStartRequest): Promise<AuthDeviceLoginChallenge>;
  pollDeviceLogin(input: AuthDeviceLoginPollRequest): Promise<AuthDeviceLoginPollResult>;
  completeDeviceLogin(input: AuthDeviceLoginAttemptRequest): Promise<AuthSession>;
  cancelDeviceLogin(input: AuthDeviceLoginAttemptRequest): Promise<void>;
  logout(): Promise<void>;
  logoutAll(): Promise<void>;
  /**
   * サイトのパスワードロックの状態。`required` が false（パスワード未設定）なら
   * ロックは存在せず、`authorized` も常に true。
   */
  getAccessStatus(): Promise<{ required: boolean; authorized: boolean }>;
  /** 解除クッキーを破棄する（共有端末でロック画面に戻す）。 */
  lockSiteAccess(): Promise<void>;
  getSavedAccounts(): Promise<SavedAccount[]>;
  switchAccount(userId: string): Promise<AuthSession>;
  removeAccount(userId: string): Promise<void>;
  fetchSubscription(input: SubscriptionFetchRequest): Promise<SubscriptionInfo>;
  fetchMainGames(input: GamesFetchRequest): Promise<GameInfo[]>;
  fetchStorePanels(input: GamesFetchRequest): Promise<GamePanelResult[]>;
  fetchFeaturedGames(input: GamesFetchRequest): Promise<GameInfo[]>;
  fetchLibraryGames(input: GamesFetchRequest): Promise<GameInfo[]>;
  browseCatalog(input: CatalogBrowseRequest): Promise<CatalogBrowseResult>;
  fetchPublicGames(): Promise<GameInfo[]>;
  resolveLaunchAppId(input: ResolveLaunchIdRequest): Promise<string | null>;
  resolveStoreUrl(input: ResolveStoreUrlRequest): Promise<string | null>;
  markGameOwned(input: MarkGameOwnedRequest): Promise<MarkGameOwnedResult>;
  createSession(input: SessionCreateRequest): Promise<SessionInfo>;
  pollSession(input: SessionPollRequest): Promise<SessionInfo>;
  reportSessionAd(input: SessionAdReportRequest): Promise<SessionInfo>;
  stopSession(input: SessionStopRequest): Promise<void>;
  /** Get list of active sessions (status 2 or 3) */
  getActiveSessions(token?: string, streamingBaseUrl?: string): Promise<ActiveSessionInfo[]>;
  /** Claim/resume an existing session */
  claimSession(input: SessionClaimRequest): Promise<SessionInfo>;
  getNativeStreamerStatus(): Promise<NativeStreamerStatus>;
  getNativeCloudGsyncCapabilities(): Promise<NativeCloudGsyncCapabilities>;
  /** Show dialog asking user how to handle session conflict */
  showSessionConflictDialog(): Promise<SessionConflictChoice>;
  connectSignaling(input: SignalingConnectRequest): Promise<void>;
  disconnectSignaling(): Promise<void>;
  sendAnswer(input: SendAnswerRequest): Promise<void>;
  sendIceCandidate(input: IceCandidatePayload): Promise<void>;
  sendNativeInput(input: NativeInputPacket): void;
  setNativeInputPaused(paused: boolean): void;
  updateNativeRenderSurface(input: NativeRenderSurfaceUpdate): void;
  updateNativeShortcuts(shortcuts: NativeStreamerShortcutBindings): void;
  requestKeyframe(input: KeyframeRequest): Promise<void>;
  onSignalingEvent(listener: (event: MainToRendererSignalingEvent) => void): () => void;
  quitApp(): Promise<void>;
  setFullscreen(v: boolean): Promise<void>;
  toggleFullscreen(): Promise<void>;
  togglePointerLock(): Promise<void>;
  /** Notify main process that pointer lock state changed (active = true/false). */
  notifyPointerLockChange(active: boolean, suppressEscapeFullscreenGrace?: boolean): void;
  /** Read plain text from the OS clipboard through Electron main process */
  readClipboardText(): Promise<string>;
  getSettings(): Promise<Settings>;
  setSetting<K extends keyof Settings>(key: K, value: Settings[K]): Promise<void>;
  resetSettings(): Promise<Settings>;
  getMicrophonePermission(): Promise<MicrophonePermissionResult>;
  /** Export logs in redacted format */
  exportLogs(format?: "text" | "json"): Promise<string>;
  /** Ping all regions and return latency results */
  pingRegions(regions: StreamRegion[]): Promise<PingResult[]>;

  /** Persist a PNG screenshot from a renderer-generated data URL */
  saveScreenshot(input: ScreenshotSaveRequest): Promise<ScreenshotEntry>;

  /** List recent screenshots from the persistent screenshot directory */
  listScreenshots(): Promise<ScreenshotEntry[]>;

  /** Delete a screenshot from the persistent screenshot directory */
  deleteScreenshot(input: ScreenshotDeleteRequest): Promise<void>;

  /** Export a screenshot to a user-selected path */
  saveScreenshotAs(input: ScreenshotSaveAsRequest): Promise<ScreenshotSaveAsResult>;

  /** Open a trusted external URL in the OS default browser */
  openExternalUrl(url: string): Promise<void>;

  /** Begin a new recording session; returns a recordingId to use for subsequent calls */
  beginRecording(input: RecordingBeginRequest): Promise<RecordingBeginResult>;

  /** Stream a chunk of recorded video data to the main process */
  sendRecordingChunk(input: RecordingChunkRequest): Promise<void>;

  /** Finalise a recording; saves the video and optional thumbnail to disk */
  finishRecording(input: RecordingFinishRequest): Promise<RecordingEntry>;

  /** Abort an in-progress recording and remove the temporary file */
  abortRecording(input: RecordingAbortRequest): Promise<void>;

  /** List all saved recordings from the recordings directory */
  listRecordings(): Promise<RecordingEntry[]>;

  /** Delete a saved recording (and its thumbnail if present) */
  deleteRecording(input: RecordingDeleteRequest): Promise<void>;

  /** List screenshot and recording media, optionally filtered by game title */
  listMediaByGame(input?: { gameTitle?: string }): Promise<MediaListingResult>;

  /** Resolve a thumbnail data URL for a media file path */
  getMediaThumbnail(input: { filePath: string }): Promise<string | null>;

  /** Trusted file:// URL for in-app playback of a video under OpenNOW media root, or null */
  getMediaPlaybackUrl(input: { filePath: string }): Promise<string | null>;

  /** Delete a media file under the OpenNOW pictures root (recordings, screenshots, etc.) */
  deleteMediaFile(input: { filePath: string }): Promise<{ ok: boolean }>;

  /** Invalidate cached / sidecar thumbnails and regenerate (returns data URL when possible) */
  regenMediaThumbnail(input: { filePath: string }): Promise<{ ok: boolean; thumbnailDataUrl: string | null }>;

  deleteCache(): Promise<void>;

  /** Fetch current GFN queue wait times from the PrintedWaste API */
  fetchPrintedWasteQueue(): Promise<PrintedWasteQueueData>;
  /** Fetch PrintedWaste server mapping metadata (includes nuked status) */
  fetchPrintedWasteServerMapping(): Promise<PrintedWasteServerMapping>;

  /** Fetch release highlights payload for a given version (defaults to current) */
  getReleaseHighlights(version?: string): Promise<ReleaseHighlightsPayload>;

}
