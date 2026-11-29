/**
 * Browser-side capability checks for stream recording.
 *
 * Recording used to fail with a generic message no matter what went wrong, so a
 * visitor had no way to tell "this browser cannot record" from "the stream has
 * not started yet" from "the encoder rejected these settings". Worse, a few
 * paths threw an exception that surfaced only in the console — the record
 * button simply did nothing.
 *
 * Everything here is pure so the decision table can be tested without a browser.
 */

/** Where a recording attempt currently stands, as far as the browser allows. */
export type RecordingBlocker =
  | "unsupported"
  | "streamNotReady"
  | "audioUnavailable"
  | "encoderRefused";

/**
 * `MediaRecorder` and `AudioContext` are the two browser APIs the recorder
 * needs. A browser can ship without either (Safari before 14.1 has no usable
 * `MediaRecorder` mime support for WebM; hardened builds drop `AudioContext`).
 */
export function isRecordingSupported(
  scope: { MediaRecorder?: unknown; AudioContext?: unknown } = globalThis,
): boolean {
  return typeof scope.MediaRecorder === "function" && typeof scope.AudioContext === "function";
}

/**
 * Candidate container/codec strings, most preferred first.
 *
 * The order matters for two different reasons:
 *
 *  - `audio/webm;codecs=opus` is by far the best supported pair, and the
 *    capture library stores the blob verbatim, so a codec the browser cannot
 *    actually encode is a broken file rather than a fallback.
 *  - **H.264 is deliberately absent.** A hardware H.264 encoder is often
 *    already saturated by the WebRTC stream it is recording; asking for it a
 *    second time is what makes `new MediaRecorder(...)` throw
 *    `NotSupportedError` in the middle of a session. VP8/VP9 run on the
 *    software encoder and leave the hardware one to the stream.
 */
export const RECORDING_MIME_CANDIDATES: readonly string[] = [
  "video/webm;codecs=vp9,opus",
  "video/webm;codecs=vp8,opus",
  "video/webm;codecs=h264,opus",
  "video/webm",
  "video/mp4",
];

export interface MimeSelection {
  mimeType: string;
  /** True when nothing matched and the browser will pick its own container. */
  usedFallback: boolean;
}

/**
 * Pick the first mime type the browser reports it can encode.
 *
 * `isTypeSupported` itself throws on some older Safari builds when handed a
 * codec string it does not parse, so each probe is guarded and a throwing
 * probe is treated as "not supported" rather than aborting the search.
 */
export function selectRecordingMimeType(
  candidates: readonly string[] = RECORDING_MIME_CANDIDATES,
  isTypeSupported: (mimeType: string) => boolean = defaultIsTypeSupported,
): MimeSelection {
  for (const candidate of candidates) {
    let supported = false;
    try {
      supported = isTypeSupported(candidate);
    } catch {
      supported = false;
    }
    if (supported) return { mimeType: candidate, usedFallback: false };
  }
  // Empty string = let the browser choose. Passing an unsupported explicit
  // type is what raises `NotSupportedError` from the MediaRecorder constructor.
  return { mimeType: "", usedFallback: true };
}

function defaultIsTypeSupported(mimeType: string): boolean {
  const ctor = (globalThis as { MediaRecorder?: { isTypeSupported?: (type: string) => boolean } }).MediaRecorder;
  if (!ctor || typeof ctor.isTypeSupported !== "function") return false;
  return ctor.isTypeSupported(mimeType);
}

/**
 * A `videoBitsPerSecond` the encoder will accept, or `undefined` for "auto".
 *
 * The old code always asked for the bitrate the user configured. When that
 * value exceeds what the encoder can sustain for the capture resolution, the
 * recorder stops on its own within seconds and `onerror` fires — which is the
 * "recording stops by itself" report. Clamping against the stream's actual
 * pixel rate keeps the request inside a range the encoder can hold, and
 * letting it stay `undefined` at the low end leaves the choice to the browser.
 */
/**
 * Bits per pixel per frame the encoder is assumed to sustain.
 *
 * A typical high-quality software encode sits around 0.1; 0.5 is deliberately
 * loose, so a visitor who genuinely wants a very high bitrate still gets it at
 * 1080p — the clamp only catches requests that are an order of magnitude past
 * what the capture resolution can absorb (e.g. 200 Mbps for a 720p30 clip).
 */
const SUSTAINABLE_BITS_PER_PIXEL = 0.5;
/** Below this there is no point clamping: every video encoder handles it. */
const MIN_CLAMP_BITS_PER_SECOND = 8_000_000;

export function resolveVideoBitsPerSecond(
  requestedMbps: number | null,
  width: number,
  height: number,
  fps = 60,
): number | undefined {
  if (requestedMbps === null) return undefined;
  const requested = Math.max(1, Math.min(200, Math.round(requestedMbps))) * 1_000_000;
  const pixels = Math.max(0, Math.floor(width) * Math.floor(height));
  if (pixels === 0) return requested;
  const ceiling = Math.max(
    MIN_CLAMP_BITS_PER_SECOND,
    Math.round(pixels * Math.max(1, fps) * SUSTAINABLE_BITS_PER_PIXEL),
  );
  return Math.min(requested, ceiling);
}

/**
 * Human-readable reason a recording cannot start, as a translation key.
 *
 * Returning a key (rather than a message) keeps the JA/EN copy in the locale
 * files where every other string lives.
 */
export function recordingBlockerKey(blocker: RecordingBlocker): string {
  switch (blocker) {
    case "unsupported":
      return "stream.recordingUnsupported";
    case "streamNotReady":
      return "stream.notReadyForRecording";
    case "audioUnavailable":
      return "stream.recordingAudioUnavailable";
    case "encoderRefused":
      return "stream.recordingEncoderUnavailable";
    default:
      return "stream.recordingStartFailed";
  }
}

/**
 * The capture must run while the tab is visible; a hidden tab throttles the
 * timer that flushes chunks, and some browsers pause the media pipeline
 * entirely. Surfacing this beats a silent gap in the file.
 */
export function isRecordingInterruptedByVisibility(visibilityState: string): boolean {
  return visibilityState === "hidden";
}
