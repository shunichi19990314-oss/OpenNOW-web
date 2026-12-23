import {
  Activity,
  ArrowDownToLine,
  Check,
  ClipboardCopy,
  Clock,
  Gauge,
  Info,
  Loader2,
  PlayCircle,
  RotateCw,
  Router,
  Settings2,
  TriangleAlert,
  Wifi,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type JSX } from "react";

import { useTranslation } from "../i18n";
import { readNavigatorConnection } from "../lib/connectionBitrate";
import { runWebRtcTest } from "../lib/connectionTest";
import { resolveSaturationStreamTarget } from "../lib/saturationStream";
import { DIAGNOSTICS_STREAM_COUNT, diagnosticsThroughputCeilingMbps } from "@shared/speedTestStream";
import {
  diagnoseWifi,
  formatWifiReport,
  gradeBufferbloat,
  gradeTranslationKey,
  renderPixelBudget,
  streamRequirements,
  summarizeLatency,
  summarizeThroughput,
  type AccessPointSnapshot,
  type LatencySummary,
  type NetworkInformationSnapshot,
  type ThroughputSummary,
  type WifiFinding,
  type WifiVerdict,
} from "../lib/wifiDiagnostics";

/**
 * Wi-Fi diagnostics page.
 *
 * Written for the report "this Wi-Fi does not hold frame rate" next to a speed
 * test showing 260 Mbps down and 6 ms idle latency — the combination that means
 * the link is fine and the *queue* is not. A speed test cannot show that, so
 * this page measures the three things it hides:
 *
 *  - throughput as a distribution (median + slowest window), not one peak;
 *  - latency while idle *and* while a download is saturating the link, so the
 *    bufferbloat increase is a measurement rather than a guess;
 *  - jitter, plus whatever the browser will admit about the Wi-Fi link itself
 *    (usually nothing — that limitation is stated, not papered over).
 *
 * Nothing is inferred that was not measured: a probe that could not run says so.
 */

/**
 * Parallel downloads used to saturate the link.
 *
 * Three is deliberate: one TCP flow over Wi-Fi quickly becomes the bottleneck
 * itself (its congestion window grows slowly, and a single flow can leave the
 * link half idle), while many flows start measuring the CPU instead. Three
 * fills the send window and the router's queue, which is what has to happen
 * before the loaded-latency probe means anything. It also stays under the
 * server's per-client concurrent-stream cap.
 */
const SATURATION_REQUESTS = DIAGNOSTICS_STREAM_COUNT;
/** How long to hold the link busy while probing latency on top of it. */
const SATURATION_WINDOW_MS = 9000;
/** Latency probe target: a tiny same-origin body, so the RTT is not a transfer. */
const LATENCY_PROBE_PATH = "/api/health";
const IDLE_LATENCY_SAMPLES = 10;
const LOADED_LATENCY_SAMPLES = 12;
/** Minimum interval between probes, so the samples are spaced, not bursty. */
const PROBE_INTERVAL_MS = 400;
/** A probe slower than this is treated as lost, not as a latency sample. */
const PROBE_TIMEOUT_MS = 2500;
/**
 * Duration of one throughput measurement window.
 *
 * A single `fetch` of a fixed body cannot distinguish "the link is 260 Mbps
 * everywhere" from "260 Mbps for a second, then 40 Mbps" — which is exactly the
 * difference the visitor is reporting. Counting bytes per second over a few
 * short windows on one long stream gives a distribution instead of a peak.
 */
const THROUGHPUT_WINDOW_MS = 1200;

export interface WifiDiagnosticsPageProps {
  /** Opens Settings › Video, where the suggested bitrate ceiling is applied. */
  onOpenStreamSettings?: () => void;
}

type Phase = "idle" | "idleLatency" | "saturate" | "webrtc" | "done";

interface MeasurementState {
  throughput: ThroughputSummary | null;
  latency: LatencySummary | null;
  network: NetworkInformationSnapshot | null;
  /**
   * Band / channel / link rate. Always null from this page: no browser exposes
   * them to a web page, and the panel says so rather than guessing.
   */
  accessPoint: AccessPointSnapshot | null;
  /** `null` = not measured; `"unknown"` = WebRTC gave no usable signal. */
  udpAvailable: boolean | "unknown" | null;
  /** Set when the run itself failed, so the page can say so and offer a retry. */
  failed: boolean;
  /**
   * True when the saturation window was not fully loaded, so the throughput
   * figure is a floor rather than a measurement of the link.
   */
  throttled: boolean;
}

const EMPTY_MEASUREMENT: MeasurementState = {
  throughput: null,
  latency: null,
  network: null,
  accessPoint: null,
  udpAvailable: null,
  throttled: false,
  failed: false,
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    window.setTimeout(resolve, ms);
  });
}

function readNetworkSnapshot(): NetworkInformationSnapshot | null {
  // The raw API object, which names the estimate `downlink` (Mbps); the
  // snapshot below normalises it. Reading `downlinkMbps` from this object was a
  // bug: the estimate showed as unavailable on every browser that exposes it.
  const connection = readNavigatorConnection() as
    | (NetworkInformationSnapshot & {
      downlink?: number;
      rtt?: number;
      saveData?: boolean;
    })
    | null;
  if (!connection) return null;
  return {
    effectiveType: typeof connection.effectiveType === "string" ? connection.effectiveType : null,
    // The Network Information API names this field `downlink` (Mbps); reading
    // `downlinkMbps` here reported "unavailable" on every browser that
    // actually exposes the estimate.
    downlinkMbps: typeof connection.downlink === "number" ? connection.downlink : null,
    downlinkRttMs: typeof connection.rtt === "number" ? connection.rtt : null,
    saveData: connection.saveData === true,
  };
}

/**
 * Device facts used by the pixel-budget line.
 *
 * Tolerates a render without a DOM (the static-render tests): the panel then
 * reports a neutral 1080p budget instead of throwing.
 */
function readDeviceSnapshot(): {
  viewportWidth: number;
  viewportHeight: number;
  devicePixelRatio: number;
  hardwareConcurrency?: number;
  deviceMemoryGb?: number;
} {
  if (typeof window === "undefined") {
    return { viewportWidth: 1920, viewportHeight: 1080, devicePixelRatio: 1 };
  }
  const navigatorWithMemory = navigator as Navigator & { deviceMemory?: number };
  return {
    viewportWidth: window.innerWidth,
    viewportHeight: window.innerHeight,
    devicePixelRatio: window.devicePixelRatio,
    hardwareConcurrency: navigator.hardwareConcurrency,
    deviceMemoryGb: navigatorWithMemory.deviceMemory,
  };
}

/**
 * One round-trip, measured with the same fetch path the app itself uses.
 *
 * Every probe carries its own timeout and shares the run's abort signal: a
 * single stalled request would otherwise hang the whole run *before* the
 * downloads are aborted, leaving them saturating the link long after the page
 * says it is done. Navigating away aborts the fetch itself, not just a flag.
 */
async function measureRoundTripMs(signal?: AbortSignal): Promise<number | null> {
  const timeout = new AbortController();
  const timer = window.setTimeout(() => timeout.abort(), PROBE_TIMEOUT_MS);
  const onAbort = (): void => timeout.abort();
  signal?.addEventListener("abort", onAbort);
  const started = performance.now();
  try {
    const response = await fetch(`${LATENCY_PROBE_PATH}?t=${Date.now()}`, {
      cache: "no-store",
      method: "GET",
      signal: timeout.signal,
    });
    if (!response.ok) return null;
    await response.arrayBuffer();
    return performance.now() - started;
  } catch {
    return null;
  } finally {
    window.clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

async function measureLatencySeries(
  count: number,
  shouldStop: () => boolean,
  signal?: AbortSignal,
): Promise<number[]> {
  const samples: number[] = [];
  for (let index = 0; index < count; index += 1) {
    if (shouldStop() || signal?.aborted) break;
    const value = await measureRoundTripMs(signal);
    if (value !== null) samples.push(value);
    await sleep(PROBE_INTERVAL_MS);
  }
  return samples;
}

interface SaturationResult {
  /** Throughput per sampling window over the whole saturation period. */
  windows: number[];
  /** Round-trips taken while the link was saturated. */
  samples: number[];
  /**
   * Whether the link was actually loaded while the loaded probes ran.
   *
   * False means the streams finished (or were refused) before the probes
   * started; the "loaded" figures are then idle figures and must not be
   * presented as a queue measurement.
   */
  saturatedDuringProbes: boolean;
  /** Milliseconds of the window with at least one download open. */
  coveredMs: number;
}

/**
 * Opens one long download and reports how many bytes each read delivered.
 *
 * The bytes come from the external saturation Worker when one is configured
 * (see `resolveSaturationStreamTarget`), otherwise from the same-origin
 * `/api/speedtest/stream` fallback. Either way it is *not* the metered
 * speedtest endpoint: that one is auth-gated and rate-limited, while this
 * probe needs a few concurrent, abortable downloads whenever the visitor
 * asks. Both sources cap every response and stop on abort.
 *
 * Returns whether the response ended on its own rather than by abort, so the
 * caller can reopen it and keep the link busy.
 */
async function openSaturatedDownload(
  controller: AbortController,
  onBytes: (bytes: number) => void,
  url: string,
): Promise<"ended" | "aborted"> {
  try {
    const response = await fetch(url, {
      cache: "no-store",
      signal: controller.signal,
    });
    if (!response.ok || !response.body) return "ended";
    const reader = response.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return "ended";
      onBytes(value?.byteLength ?? 0);
    }
  } catch {
    // Aborting is how this normally ends; a refused or failed stream only
    // shortens the saturation window and shows up in the samples.
    return "aborted";
  }
}

/**
 * Measure throughput as a *distribution* while holding the link busy.
 *
 * Three concurrent streams are opened, bytes are counted into fixed windows for
 * the duration of the saturation period, and latency is probed on top for the
 * second half of it — the first half warms the queue so the loaded samples are
 * taken against a link that is actually congested.
 *
 * Each stream is reopened when it ends: on a fast link the server's per-response
 * cap can be reached in seconds, and a run whose downloads all finished by the
 * time the probes start would report an idle link as the "loaded" latency.
 */
async function measureUnderSaturation(
  shouldStop: () => boolean,
  signal?: AbortSignal,
): Promise<SaturationResult> {
  const controllers: AbortController[] = [];
  const windows: number[] = [];
  const samples: number[] = [];

  let bytes = 0;
  let openStreams = 0;
  let bytesDuringProbes = 0;

  // Resolved before the window starts so the token round-trip is not counted
  // as saturation time. Falls back to the same-origin stream on any failure.
  const target = await resolveSaturationStreamTarget(signal);

  const startedAt = performance.now();
  const deadline = startedAt + SATURATION_WINDOW_MS;
  let streamedMs = 0;
  let streamedSince: number | null = null;
  let probingStarted = false;

  const holdStreams = async (): Promise<void> => {
    // Keeps one of the three streams open for as long as the window needs,
    // reopening it whenever the server ends the response.
    while (!shouldStop() && !signal?.aborted && performance.now() < deadline) {
      const controller = new AbortController();
      controllers.push(controller);
      openStreams += 1;
      if (openStreams === 1) streamedSince = performance.now();
      const openedAt = performance.now();
      const outcome = await openSaturatedDownload(controller, (received) => {
        bytes += received;
        if (probingStarted) bytesDuringProbes += received;
      }, target.urlForOpen());
      openStreams -= 1;
      if (openStreams === 0 && streamedSince !== null) {
        streamedMs += performance.now() - streamedSince;
        streamedSince = null;
      }
      if (outcome === "aborted") return;
      // A response that ends almost immediately was refused (rate limit) or
      // capped by the server's budget. Reopen, but not in a hot loop: hammering
      // it would turn the diagnostics run itself into the load being measured.
      if (performance.now() - openedAt < 500) {
        await sleep(250);
      }
    }
  };

  const jobs = Array.from({ length: SATURATION_REQUESTS }, holdStreams);

  let windowStart = startedAt;
  let windowStartBytes = 0;
  // Sampling latency only after the queue has filled, otherwise the "loaded"
  // figure is just the idle figure measured twice.
  const probeFloorMs = SATURATION_WINDOW_MS / 2;

  const closeWindow = (now: number): void => {
    const seconds = (now - windowStart) / 1000;
    const mbps = ((bytes - windowStartBytes) * 8) / seconds / 1_000_000;
    // A window where nothing arrived is a *stall*, which is precisely the
    // interruption this page exists to expose: record the 0 instead of
    // dropping the window and making the distribution look healthier.
    if (seconds > 0 && Number.isFinite(mbps) && mbps >= 0) windows.push(mbps);
    windowStart = now;
    windowStartBytes = bytes;
  };

  while (performance.now() - startedAt < SATURATION_WINDOW_MS && !shouldStop() && !signal?.aborted) {
    await sleep(PROBE_INTERVAL_MS);
    const now = performance.now();

    if (now - windowStart >= THROUGHPUT_WINDOW_MS) {
      closeWindow(now);
      continue;
    }
    if (now - startedAt < probeFloorMs) continue;
    if (samples.length >= LOADED_LATENCY_SAMPLES) continue;
    probingStarted = true;
    const rtt = await measureRoundTripMs(signal);
    if (rtt !== null) samples.push(rtt);
  }

  // Close the final partial window, if it carries enough time to mean anything.
  if (performance.now() - windowStart >= THROUGHPUT_WINDOW_MS / 2) {
    closeWindow(performance.now());
  }

  for (const controller of controllers) controller.abort();
  await Promise.all(jobs);

  return {
    windows,
    samples,
    // How much of the window was actually spent with a download open. A low
    // figure means the measurement was throttled (budget, refusal, a failing
    // server), and the page says so instead of reporting a quiet link.
    coveredMs: streamedMs,
    // Bytes still arriving during the probes is the only proof the queue was
    // being held down while they were taken.
    saturatedDuringProbes: bytesDuringProbes > 0 && samples.length > 0,
  };
}

export function WifiDiagnosticsPage({ onOpenStreamSettings }: WifiDiagnosticsPageProps): JSX.Element {
  const { t } = useTranslation();
  const [phase, setPhase] = useState<Phase>("idle");
  const [measurement, setMeasurement] = useState<MeasurementState>(EMPTY_MEASUREMENT);
  const [copied, setCopied] = useState(false);
  const abortRef = useRef(false);
  const runningRef = useRef(false);
  const runControllerRef = useRef<AbortController | null>(null);

  const running = phase !== "idle" && phase !== "done";

  const verdict: WifiVerdict | null = useMemo(() => {
    if (measurement.throughput === null && measurement.latency === null) return null;
    return diagnoseWifi({
      throughput: measurement.throughput,
      latency: measurement.latency,
      accessPoint: measurement.accessPoint,
      network: measurement.network,
      udpAvailable: measurement.udpAvailable,
    });
  }, [measurement]);

  // Read per mount, not per render: `innerWidth` is a live value, and a resize
  // while the page is open should not repaint the whole panel.
  const device = useMemo(() => readDeviceSnapshot(), []);
  const requirements = useMemo(() => streamRequirements(), []);

  useEffect(() => () => {
    // A visitor navigating away mid-run must not leave requests in flight:
    // the flag stops the loop, the controller cancels the fetches it is inside.
    abortRef.current = true;
    runControllerRef.current?.abort();
  }, []);

  const runDiagnostics = useCallback(async () => {
    if (runningRef.current) return;
    runningRef.current = true;
    abortRef.current = false;
    // One controller for the whole run: leaving the page aborts the in-flight
    // fetches themselves, not just a flag the loop checks between awaits.
    runControllerRef.current?.abort();
    runControllerRef.current = new AbortController();
    const signal = runControllerRef.current.signal;
    setCopied(false);
    // The band, channel and link rate are not exposed to web pages at all, so
    // the access-point panel says "unavailable" instead of guessing.
    setMeasurement({
      ...EMPTY_MEASUREMENT,
      network: readNetworkSnapshot(),
      accessPoint: null,
    });
    const shouldStop = (): boolean => abortRef.current;

    // The whole run is wrapped: a thrown fetch (or anything unexpected in the
    // probes) must still release `runningRef`, otherwise the start button stays
    // disabled for the life of the page. This page exists for unstable links,
    // where a mid-run failure is the normal case rather than an exotic one.
    try {
      // 1. Idle latency first: once anything saturates the link, a "baseline"
      //    measurement is no longer a baseline.
      setPhase("idleLatency");
      const idleSamples = await measureLatencySeries(IDLE_LATENCY_SAMPLES, shouldStop, signal);
      if (shouldStop()) {
        setPhase("idle");
        return;
      }

    // 2. Saturate the link for a fixed window, counting bytes per window (the
    //    throughput distribution) and probing latency on top of the load (the
    //    bufferbloat figure). This is the measurement a speed test cannot make.
      setPhase("saturate");
      const saturated = await measureUnderSaturation(shouldStop, signal);
      setMeasurement((current) => ({
      ...current,
      // The loaded samples only describe the queue if bytes were still flowing
      // while they were taken. Otherwise treat the queue as unmeasured.
      latency: summarizeLatency(
        idleSamples,
        saturated.saturatedDuringProbes ? saturated.samples : [],
      ),
      throughput: summarizeThroughput(saturated.windows),
      // Less than three quarters of the window with a stream open means the
      // server was not actually saturating the link (budget, refusal, a failing
      // probe): the rate below is then a floor, not the line's speed.
        throttled: saturated.coveredMs < SATURATION_WINDOW_MS * 0.75,
      }));

      // 3. UDP egress. A stream cannot recover on a TCP-only path.
      setPhase("webrtc");
      const webrtc = await runWebRtcTest();
      if (shouldStop()) {
        setPhase("idle");
        return;
      }
      setMeasurement((current) => ({
        ...current,
        // A host candidate only proves the local stack can produce UDP.
        // Outbound UDP is proven by a server-reflexive candidate, which needs a
        // STUN response — without one, "blocked" would be a guess.
        udpAvailable: webrtc.hasServerReflexive
          ? webrtc.hasUdp
          : "unknown",
      }));

      setPhase("done");
    } catch {
      // Partial results are kept: whatever was measured is still worth showing,
      // and the notice says which part is missing.
      setMeasurement((current) => ({ ...current, failed: true }));
      setPhase("idle");
    } finally {
      runningRef.current = false;
    }
  }, []);

  const copyReport = useCallback(async () => {
    if (!verdict) return;
    const report = formatWifiReport({
      throughput: measurement.throughput,
      latency: measurement.latency,
      accessPoint: measurement.accessPoint,
      network: measurement.network,
      device,
      verdict,
      udpAvailable: measurement.udpAvailable,
      userAgent: navigator.userAgent,
    });
    try {
      await navigator.clipboard.writeText(report);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard access can be denied; the text stays visible on screen.
      setCopied(false);
    }
  }, [device, measurement, verdict]);

  const phaseLabel = useMemo(() => t(`wifiDiagnostics.phase.${phase}`), [phase, t]);
  const pixelBudget = renderPixelBudget(device);
  // The probe is paced, so a link faster than the probe cannot be measured past
  // the probe's own ceiling. Saying so beats printing a number the link already
  // exceeded three seconds into the run.
  const ceilingNotice = isCeilingLimited(measurement.throughput)
    ? t("wifiDiagnostics.metrics.throughputCeiling", { ceiling: diagnosticsThroughputCeilingMbps() })
    : null;

  return (
    <div className="wifi-page">
      <header className="wifi-header">
        <div className="wifi-title">
          <Wifi size={20} className="wifi-title-icon" aria-hidden="true" />
          <h1>{t("wifiDiagnostics.title")}</h1>
        </div>
        <p className="wifi-subtitle">{t("wifiDiagnostics.subtitle")}</p>
        <div className="wifi-actions">
          <button
            type="button"
            className="wifi-primary-action"
            onClick={() => { void runDiagnostics(); }}
            disabled={running}
          >
            {running ? <Loader2 size={16} className="wifi-spin" aria-hidden="true" /> : <PlayCircle size={16} aria-hidden="true" />}
            {running ? phaseLabel : t("wifiDiagnostics.start")}
          </button>
          {onOpenStreamSettings && (
            <button type="button" className="wifi-secondary-action" onClick={onOpenStreamSettings}>
              <Settings2 size={16} aria-hidden="true" />
              {t("wifiDiagnostics.openStreamSettings")}
            </button>
          )}
          {verdict && !running && (
            <button type="button" className="wifi-secondary-action" onClick={() => { void copyReport(); }}>
              {copied ? <Check size={16} aria-hidden="true" /> : <ClipboardCopy size={16} aria-hidden="true" />}
              {copied ? t("wifiDiagnostics.copied") : t("wifiDiagnostics.copyReport")}
            </button>
          )}
        </div>
      </header>

      <section className="wifi-cards" aria-live="polite">
        <article className="wifi-card">
          <span className="wifi-card-label">
            <ArrowDownToLine size={14} aria-hidden="true" />
            {t("wifiDiagnostics.metrics.throughput")}
          </span>
          <span className="wifi-card-value">
            {measurement.throughput
              ? `${isCeilingLimited(measurement.throughput) ? "≥" : ""}${measurement.throughput.medianMbps}`
              : "—"}
            <small>Mbps</small>
          </span>
          <span className="wifi-card-detail">
            {measurement.throughput
              ? t("wifiDiagnostics.metrics.throughputDetail", {
                min: measurement.throughput.minMbps,
                max: measurement.throughput.maxMbps,
                drop: measurement.throughput.variabilityPct,
                samples: measurement.throughput.samples,
              })
              : t("wifiDiagnostics.metrics.notMeasured")}
          </span>
        </article>

        <article className="wifi-card">
          <span className="wifi-card-label">
            <Clock size={14} aria-hidden="true" />
            {t("wifiDiagnostics.metrics.latency")}
          </span>
          <span className="wifi-card-value">
            {measurement.latency ? measurement.latency.idleMs : "—"}
            <small>ms</small>
          </span>
          <span className="wifi-card-detail">
            {measurement.latency && measurement.latency.loadedMs !== null
              ? t("wifiDiagnostics.metrics.latencyDetail", {
                loaded: measurement.latency.loadedMs,
                increase: measurement.latency.bufferbloatMs ?? 0,
              })
              : measurement.latency
                ? t("wifiDiagnostics.metrics.loadedUnmeasured")
                : t("wifiDiagnostics.metrics.notMeasured")}
          </span>
        </article>

        <article className="wifi-card">
          <span className="wifi-card-label">
            <Activity size={14} aria-hidden="true" />
            {t("wifiDiagnostics.metrics.jitter")}
          </span>
          <span className="wifi-card-value">
            {measurement.latency ? measurement.latency.jitterMs : "—"}
            <small>ms</small>
          </span>
          <span className="wifi-card-detail">
            {measurement.latency
              ? t("wifiDiagnostics.metrics.jitterDetail", { count: measurement.latency.idleSamples })
              : t("wifiDiagnostics.metrics.notMeasured")}
          </span>
        </article>

        <article className="wifi-card">
          <span className="wifi-card-label">
            <Gauge size={14} aria-hidden="true" />
            {t("wifiDiagnostics.metrics.bufferbloat")}
          </span>
          <span className="wifi-card-value">
            {measurement.latency?.bufferbloatMs !== null &&
            measurement.latency?.bufferbloatMs !== undefined
              ? measurement.latency.bufferbloatMs
              : "—"}
            <small>ms</small>
          </span>
          <span className="wifi-card-detail">
            {measurement.latency && measurement.latency.bufferbloatMs !== null
              ? t(gradeTranslationKey(gradeBufferbloat(measurement.latency.bufferbloatMs)))
              : t("wifiDiagnostics.metrics.notMeasured")}
          </span>
        </article>
      </section>

      {measurement.failed && (
        <p className="wifi-notice wifi-notice--warn">
          <TriangleAlert size={15} aria-hidden="true" />
          {t("wifiDiagnostics.runFailed")}
        </p>
      )}

      {(ceilingNotice || measurement.throttled) && (
        <p className="wifi-panel-hint">
          {measurement.throttled
            ? t("wifiDiagnostics.metrics.throttled")
            : ceilingNotice}
        </p>
      )}

      {verdict && (
        <section className="wifi-verdict">
          <div className="wifi-verdict-head">
            <span className={`wifi-grade wifi-grade--${verdict.grade}`}>
              {t(gradeTranslationKey(verdict.grade))}
            </span>
            <h2>{t(`wifiDiagnostics.bottleneck.${verdict.bottleneck}`)}</h2>
          </div>
          <ul className="wifi-findings">
            {verdict.findings.map((finding) => (
              <FindingRow key={finding.key} finding={finding} />
            ))}
          </ul>
          {verdict.suggestedBitrateMbps > 0 && (
            <p className="wifi-suggestion">
              <Info size={15} aria-hidden="true" />
              {t("wifiDiagnostics.suggestion", { mbps: verdict.suggestedBitrateMbps })}
            </p>
          )}
        </section>
      )}

      <section className="wifi-panels">
        <article className="wifi-panel">
          <h3>
            <Router size={16} aria-hidden="true" />
            {t("wifiDiagnostics.link.title")}
          </h3>
          <dl className="wifi-facts">
            <div className="wifi-fact">
              <dt>{t("wifiDiagnostics.link.band")}</dt>
              <dd>{measurement.accessPoint?.band ?? t("wifiDiagnostics.link.unavailable")}</dd>
            </div>
            <div className="wifi-fact">
              <dt>{t("wifiDiagnostics.link.effectiveType")}</dt>
              <dd>{measurement.network?.effectiveType ?? t("wifiDiagnostics.link.unavailable")}</dd>
            </div>
            <div className="wifi-fact">
              <dt>{t("wifiDiagnostics.link.downlink")}</dt>
              <dd>
                {measurement.network?.downlinkMbps !== null && measurement.network?.downlinkMbps !== undefined
                  ? `${measurement.network.downlinkMbps} Mbps`
                  : t("wifiDiagnostics.link.unavailable")}
              </dd>
            </div>
            <div className="wifi-fact">
              <dt>{t("wifiDiagnostics.link.udp")}</dt>
              <dd>
                {measurement.udpAvailable === true
                  ? t("wifiDiagnostics.link.udpOk")
                  : measurement.udpAvailable === false
                    ? t("wifiDiagnostics.link.udpBlocked")
                    : measurement.udpAvailable === "unknown"
                      ? t("wifiDiagnostics.link.udpUnknown")
                      : t("wifiDiagnostics.link.unavailable")}
              </dd>
            </div>
          </dl>
          <p className="wifi-panel-hint">{t("wifiDiagnostics.link.hint")}</p>
        </article>

        <article className="wifi-panel">
          <h3>
            <Gauge size={16} aria-hidden="true" />
            {t("wifiDiagnostics.requirements.title")}
          </h3>
          <p className="wifi-panel-body">{t("wifiDiagnostics.requirements.body")}</p>
          <ul className="wifi-requirements">
            {requirements.map((entry) => (
              <li key={entry.resolution}>
                <span className="wifi-requirement-mode">
                  {entry.resolution} · {entry.fps} fps
                </span>
                <span className="wifi-requirement-value">{entry.mbps} Mbps</span>
                {measurement.throughput && (
                  <span
                    className={`wifi-requirement-fit${
                      measurement.throughput.medianMbps >= entry.mbps * 2 ? "" : " wifi-requirement-fit--tight"
                    }`}
                  >
                    {measurement.throughput.medianMbps >= entry.mbps * 2
                      ? t("wifiDiagnostics.requirements.enough")
                      : t("wifiDiagnostics.requirements.tight")}
                  </span>
                )}
              </li>
            ))}
          </ul>
          <p className="wifi-panel-hint">
            {t("wifiDiagnostics.requirements.pixels", {
              width: pixelBudget.width,
              height: pixelBudget.height,
              megapixels: pixelBudget.megapixels,
            })}
          </p>
        </article>
      </section>

      <section className="wifi-panel">
        <h3>
          <RotateCw size={16} aria-hidden="true" />
          {t("wifiDiagnostics.checks.title")}
        </h3>
        <p className="wifi-panel-body">{t("wifiDiagnostics.checks.body")}</p>
        <ol className="wifi-checks">
          {(["measured", "settings", "router", "wired", "band"] as const).map((check) => (
            <li key={check}>
              <span className="wifi-check-index" aria-hidden="true" />
              <span>{t(`wifiDiagnostics.checks.${check}`)}</span>
            </li>
          ))}
        </ol>
      </section>
    </div>
  );
}

/**
 * True when the measured median is pinned at the probe's own aggregate ceiling.
 *
 * The comparison is loose (within 10 %) because a paced server, a busy event
 * loop and TCP overhead all pull the observed rate a little under the nominal
 * one. The point is to detect "we measured the probe", not to be exact.
 */
function isCeilingLimited(throughput: ThroughputSummary | null): boolean {
  if (!throughput || throughput.samples === 0) return false;
  const ceiling = diagnosticsThroughputCeilingMbps();
  return throughput.medianMbps >= ceiling * 0.9;
}

function FindingRow({ finding }: { finding: WifiFinding }): JSX.Element {
  const { t } = useTranslation();
  return (
    <li className="wifi-finding">
      <TriangleAlert size={14} aria-hidden="true" />
      <span>{t(finding.key, finding.values)}</span>
    </li>
  );
}
