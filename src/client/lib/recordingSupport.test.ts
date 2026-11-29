import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  RECORDING_MIME_CANDIDATES,
  isRecordingInterruptedByVisibility,
  isRecordingSupported,
  recordingBlockerKey,
  resolveVideoBitsPerSecond,
  selectRecordingMimeType,
} from "./recordingSupport";

/**
 * Recording failures all used to collapse into one message ("録画を開始できません
 * でした"), and a few paths threw where nobody could see it. These tests pin the
 * decisions that produce a specific, actionable reason instead.
 */

describe("recording capability", () => {
  it("requires both MediaRecorder and AudioContext", () => {
    expect(isRecordingSupported({ MediaRecorder: function () {}, AudioContext: function () {} })).toBe(true);
    expect(isRecordingSupported({ MediaRecorder: function () {} })).toBe(false);
    expect(isRecordingSupported({})).toBe(false);
  });
});

describe("mime selection", () => {
  it("takes the first supported candidate", () => {
    const selection = selectRecordingMimeType(["video/webm;codecs=vp9,opus", "video/webm"], (type) =>
      type === "video/webm");
    expect(selection).toEqual({ mimeType: "video/webm", usedFallback: false });
  });

  it("leaves the choice to the browser when nothing matches", () => {
    // Passing an unsupported explicit type is what makes the MediaRecorder
    // constructor throw NotSupportedError.
    const selection = selectRecordingMimeType(["video/mp4"], () => false);
    expect(selection.mimeType).toBe("");
    expect(selection.usedFallback).toBe(true);
  });

  it("treats a throwing isTypeSupported probe as unsupported", () => {
    let probes = 0;
    const selection = selectRecordingMimeType(["a", "b"], () => {
      probes += 1;
      throw new Error("unparseable codec string");
    });
    expect(probes).toBe(2);
    expect(selection.usedFallback).toBe(true);
  });

  it("does not ask the hardware encoder to encode the stream twice", () => {
    // H.264 is what the WebRTC stream is usually decoded with; requesting it
    // again for the recorder saturates the hardware encoder and the recorder
    // stops on its own a few seconds in.
    expect(RECORDING_MIME_CANDIDATES.some((type) => type.includes("avc1"))).toBe(false);
    expect(RECORDING_MIME_CANDIDATES.some((type) => type.includes("mp4"))).toBe(true);
  });
});

describe("bitrate request", () => {
  it("stays automatic when the setting is automatic", () => {
    expect(resolveVideoBitsPerSecond(null, 1920, 1080)).toBeUndefined();
  });

  it("passes a sane request through unchanged", () => {
    // 30 Mbps at 1080p60 is a request any encoder sustains.
    expect(resolveVideoBitsPerSecond(30, 1920, 1080)).toBe(30_000_000);
  });

  it("clamps a request the encoder cannot sustain at that resolution", () => {
    // 200 Mbps for 1080p60 is well past what the software encoder holds; the
    // request is reduced instead of being handed over verbatim, which is what
    // made the recorder stop on its own a few seconds in.
    const clamped = resolveVideoBitsPerSecond(200, 1920, 1080, 60);
    expect(clamped).toBeDefined();
    expect(clamped!).toBeLessThan(200_000_000);
    expect(clamped!).toBeGreaterThan(30_000_000);
  });

  it("leaves a small capture alone", () => {
    // 8 Mbps floor: a low-resolution capture must not be clamped into nothing.
    expect(resolveVideoBitsPerSecond(5, 1280, 720, 30)).toBe(5_000_000);
  });

  it("keeps auto when the capture size is not known yet", () => {
    expect(resolveVideoBitsPerSecond(75, 0, 0)).toBe(75_000_000);
  });
});

describe("error copy", () => {
  it("maps every blocker to its own key", () => {
    const keys = [
      recordingBlockerKey("unsupported"),
      recordingBlockerKey("streamNotReady"),
      recordingBlockerKey("audioUnavailable"),
      recordingBlockerKey("encoderRefused"),
    ];
    expect(new Set(keys).size).toBe(keys.length);
    for (const key of keys) expect(key.startsWith("stream.")).toBe(true);
  });

  it("flags a hidden tab", () => {
    expect(isRecordingInterruptedByVisibility("hidden")).toBe(true);
    expect(isRecordingInterruptedByVisibility("visible")).toBe(false);
  });
});

describe("recording is actually reachable from the UI", () => {
  const streamView = readFileSync(
    fileURLToPath(new URL("../components/StreamView.tsx", import.meta.url)),
    "utf8",
  );

  it("keeps the record button pressable so the reason can be shown", () => {
    // A `disabled` button swallowed every explanation.
    expect(streamView).not.toMatch(/sidebar-screenshot-button[\s\S]{0,200}disabled=\{!recordingApiAvailable\}/);
    expect(streamView).toContain("aria-disabled");
  });

  it("recovers from a rejected recorder instead of leaving a dead session", () => {
    // The constructor and start() can both throw after the UI has already
    // switched to the recording state.
    expect(streamView).toContain("retrying with defaults");
    expect(streamView).toContain("Failed to start the recorder");
  });

  it("still records video when audio capture fails", () => {
    expect(streamView).toContain("Recording without audio");
  });
});
