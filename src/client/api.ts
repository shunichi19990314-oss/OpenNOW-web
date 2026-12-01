import type {
  AuthDeviceLoginChallenge,
  AuthRefreshStatus,
  AuthSession,
  GameInfo,
  IceCandidatePayload,
  KeyframeRequest,
  MainToRendererSignalingEvent,
  OpenNowApi,
  PingResult,
  RecordingEntry,
  ScreenshotEntry,
  SendAnswerRequest,
  Settings,
  SignalingConnectRequest,
} from "@shared/gfn";
import {
  createUnsupportedNativeStreamerStatus,
} from "@shared/gfn";
import { unsupportedNativeCloudGsyncCapabilities } from "@shared/cloudGsync";
import type { BrowserSession, QrChallenge, QrPollResult } from "./types";
import { WEB_DEFAULT_SETTINGS } from "./webDefaults";
import {
  detectInteractionModeFromEnvironment,
  detectPointerClass,
  migrateTabletModeSetting,
  resolveInteractionMode,
  resolveTouchGamepadDefault,
} from "./lib/touchDevices";

export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(path, {
    ...init,
    credentials: "same-origin",
    headers: {
      ...(init.body ? { "Content-Type": "application/json" } : {}),
      "X-OpenNOW-Client": "web",
      ...init.headers,
    },
  });
  if (!response.ok) {
    const payload = await response.json().catch(() => null) as {
      error?: string;
      message?: string;
      upstreamCode?: number;
    } | null;
    // Some routes return a machine-readable `error` code plus a human `message`
    // (the AI proxy does). Preferring the code showed visitors "missing_key"
    // instead of the sentence explaining what to do, so the message wins and
    // the code stays available on the error for callers that switch on it.
    const error = new Error(
      payload?.message ?? payload?.error ?? `リクエストに失敗しました (${response.status})`,
    ) as Error & {
      upstreamCode?: number;
      httpStatus?: number;
      errorCode?: string;
    };
    if (typeof payload?.error === "string") {
      error.errorCode = payload.error;
    }
    // Preserve the CloudMatch protocol code (e.g. 69 = queue abandoned) so
    // callers can react to specific upstream outcomes.
    if (typeof payload?.upstreamCode === "number") {
      error.upstreamCode = payload.upstreamCode;
    }
    error.httpStatus = response.status;
    throw error;
  }
  if (response.status === 204) return undefined as T;
  return response.json() as Promise<T>;
}

function toAuthSession(session: BrowserSession): AuthSession {
  return {
    provider: session.provider,
    user: session.user,
    tokens: {
      accessToken: "server-managed",
      idToken: "server-managed",
      expiresAt: Number.MAX_SAFE_INTEGER,
    },
  };
}

function readSettings(): Settings {
  try {
    const raw = localStorage.getItem("opennow.web.settings");
    // `tabletModeEnabled` was removed from `Settings` in favour of
    // `interactionMode`, but existing installs still have it stored. It is read
    // here as a legacy field so an existing choice survives the upgrade.
    const stored = raw
      ? JSON.parse(raw) as Partial<Settings> & { tabletModeEnabled?: boolean }
      : {};
    return {
      ...WEB_DEFAULT_SETTINGS,
      ...stored,
      // Only fills the field the user never set. A tablet that has already made
      // a choice reads `stored.touchGamepadEnabled` untouched, so turning the
      // gamepad off stays off.
      touchGamepadEnabled: resolveTouchGamepadDefault(
        detectPointerClass(),
        stored.touchGamepadEnabled,
      ),
      // The interaction mode is the umbrella setting. A stored value wins; the
      // previous `tabletModeEnabled` boolean is migrated (true meant tablet mode,
      // which is exactly the `tablet` preset); otherwise the device decides, so
      // a tablet is never stuck looking like a desktop.
      interactionMode: resolveInteractionMode(
        stored.interactionMode ?? migrateTabletModeSetting(stored.tabletModeEnabled),
        detectInteractionModeFromEnvironment(),
      ),
      streamClientMode: "web",
      transportMode: "webrtc",
      showNativeStreamerStats: false,
      nativeExternalRenderer: false,
    };
  } catch {
    return { ...WEB_DEFAULT_SETTINGS };
  }
}

function writeSettings(settings: Settings): void {
  localStorage.setItem("opennow.web.settings", JSON.stringify(settings));
}

type SignalingListener = (event: MainToRendererSignalingEvent) => void;
let socket: WebSocket | null = null;
const signalingListeners = new Set<SignalingListener>();

function emitSignaling(event: MainToRendererSignalingEvent): void {
  for (const listener of signalingListeners) listener(event);
}

function sendSignal(type: string, payload?: unknown): Promise<void> {
  if (!socket || socket.readyState !== WebSocket.OPEN) {
    return Promise.reject(new Error("シグナリングブリッジに接続されていません。"));
  }
  socket.send(JSON.stringify({ type, ...(payload === undefined ? {} : { payload }) }));
  return Promise.resolve();
}

async function connectSignaling(payload: SignalingConnectRequest): Promise<void> {
  socket?.close();
  const protocol = location.protocol === "https:" ? "wss:" : "ws:";
  socket = new WebSocket(`${protocol}//${location.host}/api/signaling`);
  await new Promise<void>((resolve, reject) => {
    const activeSocket = socket;
    if (!activeSocket) return reject(new Error("シグナリング接続を作成できません。"));
    activeSocket.onopen = () => {
      activeSocket.send(JSON.stringify({ type: "connect", payload: { ...payload, nativeStreamer: undefined } }));
      resolve();
    };
    activeSocket.onerror = () => reject(new Error("シグナリングブリッジを開けません。"));
    activeSocket.onmessage = (message) => {
      if (socket !== activeSocket) return; // superseded connection
      try {
        const parsed = JSON.parse(String(message.data)) as { type?: string; payload?: MainToRendererSignalingEvent };
        if (parsed.type === "event" && parsed.payload) emitSignaling(parsed.payload);
      } catch {
        emitSignaling({ type: "error", message: "シグナリングメッセージの形式が正しくありません。" });
      }
    };
    // A socket replaced by a reconnect (connectSignaling closes the previous
    // one) must not emit "disconnected": App's recovery logic would treat it
    // as a failed attach and tear down the brand-new session.
    activeSocket.onclose = (event) => {
      if (socket !== activeSocket) return;
      emitSignaling({ type: "disconnected", reason: event.reason || "bridge closed" });
    };
  });
}

/**
 * Capture persistence.
 *
 * Recordings used to live only in these arrays. The MediaRecorder output was
 * collected into a Blob and handed a `URL.createObjectURL()` path, so the clip
 * played fine until the tab was reloaded — then it was gone, with no warning.
 * "Screen recording does not work" is what that looks like from the outside.
 *
 * A clip is written to IndexedDB as soon as it finishes, and the list is read
 * back on start-up, so captures survive a reload. IndexedDB (not localStorage)
 * because a few minutes of 1080p is far past the ~5 MB string quota, and unlike
 * a blob URL its entries outlive the document that made them.
 */
const CAPTURE_DB_NAME = "opennow.captures";
const CAPTURE_DB_VERSION = 1;
const RECORDING_STORE = "recordings";
const SCREENSHOT_STORE = "screenshots";

let captureDbPromise: Promise<IDBDatabase | null> | null = null;

function captureDb(): Promise<IDBDatabase | null> {
  if (captureDbPromise) return captureDbPromise;
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  captureDbPromise = new Promise((resolve) => {
    let request: IDBOpenDBRequest;
    try {
      request = indexedDB.open(CAPTURE_DB_NAME, CAPTURE_DB_VERSION);
    } catch {
      resolve(null);
      return;
    }
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(RECORDING_STORE)) db.createObjectStore(RECORDING_STORE, { keyPath: "id" });
      if (!db.objectStoreNames.contains(SCREENSHOT_STORE)) db.createObjectStore(SCREENSHOT_STORE, { keyPath: "id" });
    };
    request.onsuccess = () => resolve(request.result);
    // Private-mode browsers reject the open outright; captures then degrade to
    // session-only instead of breaking the page.
    request.onerror = () => resolve(null);
    request.onblocked = () => resolve(null);
  });
  return captureDbPromise;
}

async function putCapture<T>(store: string, value: T): Promise<void> {
  const db = await captureDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const transaction = db.transaction(store, "readwrite");
      transaction.objectStore(store).put(value);
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => resolve();
      transaction.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}

async function deleteCapture(store: string, id: string): Promise<void> {
  const db = await captureDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const transaction = db.transaction(store, "readwrite");
      transaction.objectStore(store).delete(id);
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

async function readCaptures<T>(store: string): Promise<T[]> {
  const db = await captureDb();
  if (!db) return [];
  return new Promise<T[]>((resolve) => {
    try {
      const transaction = db.transaction(store, "readonly");
      const request = transaction.objectStore(store).getAll();
      request.onsuccess = () => resolve((request.result as T[]) ?? []);
      request.onerror = () => resolve([]);
    } catch {
      resolve([]);
    }
  });
}

const screenshots: ScreenshotEntry[] = [];
const recordings: RecordingEntry[] = [];
interface StoredRecording {
  id: string;
  fileName: string;
  createdAtMs: number;
  durationMs: number;
  gameTitle?: string;
  thumbnailDataUrl?: string;
  mimeType: string;
  blob: Blob;
}
const recordingChunks = new Map<string, { mimeType: string; chunks: ArrayBuffer[] }>();

/** Blob-backed clips: the object URL is created once and reused by the list. */
const recordingBlobUrls = new Map<string, string>();

function toRecordingEntry(stored: StoredRecording, filePath: string): RecordingEntry {
  return {
    id: stored.id,
    fileName: stored.fileName,
    filePath,
    createdAtMs: stored.createdAtMs,
    sizeBytes: stored.blob.size,
    durationMs: stored.durationMs,
    gameTitle: stored.gameTitle,
    thumbnailDataUrl: stored.thumbnailDataUrl,
  };
}

// Restore captures from the previous session. Runs once, in the background, so
// nothing on start-up waits for it; the lists are small and already sorted.
let capturesRestored: Promise<void> | null = null;
function restoreCaptures(): Promise<void> {
  if (capturesRestored) return capturesRestored;
  capturesRestored = (async () => {
    const [storedRecordings, storedScreenshots] = await Promise.all([
      readCaptures<StoredRecording>(RECORDING_STORE),
      readCaptures<ScreenshotEntry>(SCREENSHOT_STORE),
    ]);
    for (const stored of storedRecordings) {
      if (recordings.some((entry) => entry.id === stored.id)) continue;
      const url = URL.createObjectURL(stored.blob);
      recordingBlobUrls.set(stored.id, url);
      recordings.push(toRecordingEntry(stored, url));
    }
    for (const shot of storedScreenshots) {
      if (!screenshots.some((entry) => entry.id === shot.id)) screenshots.push(shot);
    }
    const newestFirst = (left: { createdAtMs: number }, right: { createdAtMs: number }): number =>
      right.createdAtMs - left.createdAtMs;
    recordings.sort(newestFirst);
    screenshots.sort(newestFirst);
  })();
  return capturesRestored;
}
void restoreCaptures();
const updaterState = {
  status: "disabled" as const,
  currentVersion: "0.5.1-web",
  currentDisplayVersion: "0.5.1 Web",
  updateSource: "github-releases" as const,
  canCheck: false,
  canDownload: false,
  canInstall: false,
  isPackaged: true,
  message: "Web 版アプリはホスト側で更新されます。",
};

const REGION_PING_CONCURRENCY = 6;
const REGION_PING_TIMEOUT_MS = 6_000;

async function measureRegionLatency(url: string): Promise<PingResult> {
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), REGION_PING_TIMEOUT_MS);

  try {
    const target = new URL(url);
    if (target.protocol !== "https:") {
      throw new Error("リージョンの遅延測定には HTTPS が必要です。");
    }

    const startedAt = performance.now();
    await fetch(target.toString(), {
      method: "GET",
      mode: "no-cors",
      cache: "no-store",
      credentials: "omit",
      redirect: "follow",
      referrerPolicy: "no-referrer",
      signal: controller.signal,
    });

    return {
      url,
      pingMs: Math.max(1, Math.round(performance.now() - startedAt)),
    };
  } catch (error) {
    return {
      url,
      pingMs: null,
      error: error instanceof Error ? error.message : "リージョンのレイテンシ計測に失敗しました。",
    };
  } finally {
    window.clearTimeout(timeout);
  }
}

async function pingRegionsInBrowser(regions: Parameters<OpenNowApi["pingRegions"]>[0]): Promise<PingResult[]> {
  const results = new Array<PingResult>(regions.length);
  let nextIndex = 0;

  const worker = async (): Promise<void> => {
    while (nextIndex < regions.length) {
      const index = nextIndex;
      nextIndex += 1;
      results[index] = await measureRegionLatency(regions[index].url);
    }
  };

  await Promise.all(
    Array.from(
      { length: Math.min(REGION_PING_CONCURRENCY, regions.length) },
      () => worker(),
    ),
  );

  return results;
}

const bridge: OpenNowApi = {
  getAuthSession: async () => {
    const result = await api<{ session: BrowserSession | null; refresh?: AuthRefreshStatus }>("/api/session");
    return {
      session: result.session ? toAuthSession(result.session) : null,
      refresh: result.refresh ?? {
        attempted: false,
        forced: false,
        outcome: "not_attempted",
        message: "サーバー管理の Web セッションです。",
      },
    };
  },
  getLoginProviders: () => api("/api/providers"),
  getRegions: () => api("/api/regions"),
  login: async () => { throw new Error("OpenNOW Web は QR コードでのサインインを使用します。"); },
  startDeviceLogin: async (input) => {
    const challenge = await api<QrChallenge>("/api/auth/qr/start", { method: "POST", body: JSON.stringify(input) });
    return { ...challenge, deviceCode: challenge.attemptId } satisfies AuthDeviceLoginChallenge;
  },
  pollDeviceLogin: async (input) => {
    const result = await api<QrPollResult>("/api/auth/qr/poll", { method: "POST", body: JSON.stringify({ attemptId: input.attemptId }) });
    return { ...result, session: result.session ? toAuthSession(result.session) : undefined };
  },
  completeDeviceLogin: async () => {
    const result = await api<{ session: BrowserSession | null }>("/api/session");
    if (!result.session) throw new Error("QR コードでのサインインが完了しませんでした。");
    return toAuthSession(result.session);
  },
  cancelDeviceLogin: (input) => api("/api/auth/qr/cancel", { method: "POST", body: JSON.stringify(input) }),
  logout: () => api("/api/logout", { method: "POST" }),
  logoutAll: () => api("/api/logout", { method: "POST" }),
  getSavedAccounts: async () => {
    const result = await api<{ session: BrowserSession | null }>("/api/session");
    return result.session ? [{
      userId: result.session.user.userId,
      displayName: result.session.user.displayName,
      email: result.session.user.email,
      avatarUrl: result.session.user.avatarUrl,
      membershipTier: result.session.user.membershipTier,
      providerCode: result.session.provider.code,
    }] : [];
  },
  switchAccount: async () => {
    const result = await api<{ session: BrowserSession | null }>("/api/session");
    if (!result.session) throw new Error("保存されたアカウントが見つかりません。");
    return toAuthSession(result.session);
  },
  removeAccount: () => api("/api/logout", { method: "POST" }),
  fetchSubscription: () => api("/api/subscription"),
  fetchPersistentStorageLocations: async () => ({ locations: [] }),
  resetPersistentStorage: async (input = {}) => ({ ok: true, storageRegion: input.storageRegion ?? null }),
  fetchGameAccountConnections: async () => ({ accounts: [], fetchedAt: Date.now() }),
  linkGameAccount: async () => { throw new Error("アカウントの連携は GeForce NOW の Web サイトで行ってください。"); },
  unlinkGameAccount: async () => { throw new Error("アカウントの連携解除は GeForce NOW の Web サイトで行ってください。"); },
  resyncGameAccount: async () => { throw new Error("アカウントの同期は GeForce NOW の Web サイトで行ってください。"); },
  fetchMainGames: async () => (await api<{ games: GameInfo[] }>("/api/catalog")).games,
  fetchStorePanels: async () => {
    const games = (await api<{ games: GameInfo[] }>("/api/catalog")).games;
    return [{ id: "web-catalog", title: "注目", sections: [{ id: "featured", title: "注目", games }] }];
  },
  // Its own route: the hero must not wait for the full catalogue, which is what
  // it used to do when this read `/api/catalog`.
  fetchFeaturedGames: async () => (await api<{ games: GameInfo[] }>("/api/catalog/featured")).games,
  fetchLibraryGames: async () => (await api<{ games: GameInfo[] }>("/api/library")).games,
  browseCatalog: (input) => api(`/api/catalog${input.searchQuery ? `?q=${encodeURIComponent(input.searchQuery)}` : ""}`),
  fetchPublicGames: () => api("/api/public-games"),
  resolveLaunchAppId: async (input) => (await api<{ appId: string | null }>("/api/resolve-launch-id", { method: "POST", body: JSON.stringify(input) })).appId,
  resolveStoreUrl: async (input) => (await api<{ url: string | null }>("/api/resolve-store-url", { method: "POST", body: JSON.stringify(input) })).url,
  markGameOwned: (input) => api("/api/mark-owned", { method: "POST", body: JSON.stringify(input) }),
  getPendingDirectLaunchRequest: async () => null,
  onDirectLaunchRequest: () => () => {},
  createSession: (input) => api("/api/stream/create", { method: "POST", body: JSON.stringify({ ...input, token: undefined, settings: { ...input.settings, clientMode: "web", transportMode: "webrtc" } }) }),
  pollSession: (input) => api("/api/stream/poll", { method: "POST", body: JSON.stringify({ ...input, token: undefined }) }),
  reportSessionAd: (input) => api("/api/stream/report-ad", { method: "POST", body: JSON.stringify({ ...input, token: undefined }) }),
  stopSession: (input) => api("/api/stream/stop", { method: "POST", body: JSON.stringify({ ...input, token: undefined }) }),
  getActiveSessions: async () => (await api<{ sessions: Awaited<ReturnType<OpenNowApi["getActiveSessions"]>> }>("/api/active-sessions")).sessions,
  claimSession: (input) => api("/api/stream/claim", { method: "POST", body: JSON.stringify({ ...input, token: undefined, settings: input.settings ? { ...input.settings, clientMode: "web", transportMode: "webrtc" } : undefined }) }),
  getNativeStreamerStatus: async () => createUnsupportedNativeStreamerStatus(),
  getNativeCloudGsyncCapabilities: async () => unsupportedNativeCloudGsyncCapabilities("Browser WebRTC mode"),
  showSessionConflictDialog: async () => "resume",
  connectSignaling,
  disconnectSignaling: async () => { if (socket?.readyState === WebSocket.OPEN) await sendSignal("disconnect"); socket?.close(); socket = null; },
  sendAnswer: (payload: SendAnswerRequest) => sendSignal("answer", payload),
  sendIceCandidate: (payload: IceCandidatePayload) => sendSignal("ice", payload),
  sendNativeInput: () => {},
  setNativeInputPaused: () => {},
  updateNativeRenderSurface: () => {},
  updateNativeShortcuts: () => {},
  requestKeyframe: (payload: KeyframeRequest) => sendSignal("keyframe", payload),
  onSignalingEvent: (listener) => { signalingListeners.add(listener); return () => signalingListeners.delete(listener); },
  onToggleFullscreen: () => () => {},
  onExitFullscreen: () => () => {},
  quitApp: async () => { location.assign("/"); },
  getUpdaterState: async () => updaterState,
  checkForUpdates: async () => updaterState,
  downloadUpdate: async () => updaterState,
  installUpdateAndRestart: async () => updaterState,
  onUpdaterStateChanged: () => () => {},
  setFullscreen: async (value) => { if (value && !document.fullscreenElement) await document.documentElement.requestFullscreen(); else if (!value && document.fullscreenElement) await document.exitFullscreen(); },
  toggleFullscreen: async () => { if (document.fullscreenElement) await document.exitFullscreen(); else await document.documentElement.requestFullscreen(); },
  togglePointerLock: async () => { if (document.pointerLockElement) document.exitPointerLock(); else await document.documentElement.requestPointerLock(); },
  notifyPointerLockChange: () => {},
  readClipboardText: () => navigator.clipboard.readText(),
  getSettings: async () => readSettings(),
  setSetting: async (key, value) => { const settings = readSettings(); settings[key] = value; settings.streamClientMode = "web"; settings.transportMode = "webrtc"; writeSettings(settings); },
  resetSettings: async () => {
    // Same device-appropriate default the first load uses: resetting on a
    // tablet must not silently turn its on-screen gamepad back off.
    const settings = {
      ...WEB_DEFAULT_SETTINGS,
      touchGamepadEnabled: resolveTouchGamepadDefault(detectPointerClass(), undefined),
      // Resetting must not strand a tablet in the mouse-only preset.
      interactionMode: detectInteractionModeFromEnvironment(),
    };
    writeSettings(settings);
    return settings;
  },
  selectNativeStreamerExecutable: async () => null,
  getMicrophonePermission: async () => ({ platform: "linux", isMacOs: false, status: "not-applicable", granted: false, canRequest: true, shouldUseBrowserApi: true }),
  exportLogs: async () => "OpenNOW Web のログはブラウザの開発者コンソールで確認できます。",
  pingRegions: pingRegionsInBrowser,
  saveScreenshot: async (input) => {
    const id = crypto.randomUUID();
    const entry: ScreenshotEntry = { id, fileName: `${input.gameTitle ?? "OpenNOW"}-${Date.now()}.png`, filePath: id, createdAtMs: Date.now(), sizeBytes: input.dataUrl.length, dataUrl: input.dataUrl };
    screenshots.unshift(entry);
    void putCapture(SCREENSHOT_STORE, entry);
    return entry;
  },
  listScreenshots: async () => { await restoreCaptures(); return screenshots; },
  deleteScreenshot: async (input) => {
    const index = screenshots.findIndex((item) => item.id === input.id);
    if (index >= 0) screenshots.splice(index, 1);
    await deleteCapture(SCREENSHOT_STORE, input.id);
  },
  saveScreenshotAs: async (input) => { const item = screenshots.find((entry) => entry.id === input.id); if (!item) return { saved: false }; const anchor = document.createElement("a"); anchor.href = item.dataUrl; anchor.download = item.fileName; anchor.click(); return { saved: true, filePath: item.fileName }; },
  onTriggerScreenshot: () => () => {},
  onExternalEscape: () => () => {},
  openExternalUrl: async (url) => { const parsed = new URL(url); if (!["http:", "https:"].includes(parsed.protocol)) throw new Error("サポートされていない外部 URL です。"); window.open(parsed.toString(), "_blank", "noopener,noreferrer"); },
  beginRecording: async (input) => { const recordingId = crypto.randomUUID(); recordingChunks.set(recordingId, { mimeType: input.mimeType, chunks: [] }); return { recordingId }; },
  sendRecordingChunk: async (input) => { recordingChunks.get(input.recordingId)?.chunks.push(input.chunk); },
  finishRecording: async (input) => {
    const pending = recordingChunks.get(input.recordingId);
    if (!pending) throw new Error("録画が見つかりません。");
    if (pending.chunks.length === 0) throw new Error("録画データが空です。");
    const blob = new Blob(pending.chunks, { type: pending.mimeType || "video/webm" });
    // The extension follows the mime the browser actually encoded; labelling an
    // MP4 capture ".webm" makes the downloaded file refuse to open.
    const extension = pending.mimeType.includes("mp4") ? "mp4" : "webm";
    const stored: StoredRecording = {
      id: input.recordingId,
      fileName: `${input.gameTitle ?? "OpenNOW"}-${Date.now()}.${extension}`,
      createdAtMs: Date.now(),
      durationMs: input.durationMs,
      gameTitle: input.gameTitle,
      thumbnailDataUrl: input.thumbnailDataUrl,
      mimeType: pending.mimeType || "video/webm",
      blob,
    };
    const filePath = URL.createObjectURL(blob);
    recordingBlobUrls.set(stored.id, filePath);
    const entry = toRecordingEntry(stored, filePath);
    recordings.unshift(entry);
    recordingChunks.delete(input.recordingId);
    // Persist in the background: a big clip can take a moment to write, and the
    // caller needs its entry as soon as the recorder stops.
    void putCapture(RECORDING_STORE, stored);
    return entry;
  },
  abortRecording: async (input) => { recordingChunks.delete(input.recordingId); },
  listRecordings: async () => { await restoreCaptures(); return recordings; },
  deleteRecording: async (input) => {
    const index = recordings.findIndex((item) => item.id === input.id);
    if (index >= 0) {
      URL.revokeObjectURL(recordings[index].filePath);
      recordings.splice(index, 1);
    }
    recordingBlobUrls.delete(input.id);
    await deleteCapture(RECORDING_STORE, input.id);
  },
  showRecordingInFolder: async () => {},
  listMediaByGame: async (input = {}) => { await restoreCaptures(); return ({ screenshots: screenshots.filter((item) => !input.gameTitle || item.fileName.includes(input.gameTitle)), videos: recordings.filter((item) => !input.gameTitle || item.gameTitle === input.gameTitle) }); },
  getMediaThumbnail: async (input) => screenshots.find((item) => item.filePath === input.filePath)?.dataUrl ?? recordings.find((item) => item.filePath === input.filePath)?.thumbnailDataUrl ?? null,
  showMediaInFolder: async () => {},
  getMediaPlaybackUrl: async (input) => recordings.find((item) => item.filePath === input.filePath)?.filePath ?? null,
  deleteMediaFile: async (input) => {
    const index = recordings.findIndex((item) => item.filePath === input.filePath);
    if (index < 0) return { ok: false };
    const [removed] = recordings.splice(index, 1);
    URL.revokeObjectURL(removed.filePath);
    recordingBlobUrls.delete(removed.id);
    await deleteCapture(RECORDING_STORE, removed.id);
    return { ok: true };
  },
  regenMediaThumbnail: async (input) => ({ ok: true, thumbnailDataUrl: recordings.find((item) => item.filePath === input.filePath)?.thumbnailDataUrl ?? null }),
  deleteCache: async () => { localStorage.removeItem("opennow.catalog.snapshot.v1"); },
  fetchPrintedWasteQueue: async () => ({}),
  fetchPrintedWasteServerMapping: async () => ({}),
  getThanksData: async () => ({ contributors: [], supporters: [], contributorsError: "この Web 版ではコミュニティ情報を取得できません。" }),
  provisionZortosCommunityProxy: async () => { throw new Error("コミュニティプロキシの有効化は、ホスト版 Web アプリでは利用できません。"); },
  setDiscordActivity: async () => {},
  clearDiscordActivity: async () => {},
  getReleaseHighlights: async (version = "0.5.1-web") => ({ version, title: `OpenNOW ${version}`, bodyMarkdown: "OpenNOW がブラウザで使えるようになりました。", source: "fallback" }),
  ackReleaseHighlights: async () => {},
  onReleaseHighlightsShow: () => () => {},
};

export function installBrowserBridge(): void {
  window.openNow = bridge;
}
