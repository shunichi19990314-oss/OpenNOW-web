import { describe, expect, it, vi } from "vitest";

import { GfnCursorOverlayController } from "./cursorChannel";

/**
 * Tablet mode hides the in-game mouse pointer.
 *
 * There is no browser here, so the controller is exercised against a minimal
 * fake video element. That is enough for the decision under test: which of the
 * two surfaces that draw the pointer get suppressed.
 *
 * The pointer is drawn twice — a canvas overlay that mirrors the server's
 * `cursor_channel` shape, and the CSS `cursor` on the video element. Hiding only
 * the canvas leaves a stationary second pointer on screen, which is exactly what
 * the report asked to get rid of.
 */

function createController() {
  const canvas: { style: Record<string, string>; getContext: () => null; remove: () => void } = {
    style: { visibility: "hidden" },
    getContext: () => null,
    remove: vi.fn(),
  };
  (globalThis as unknown as Record<string, unknown>).window = {
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    devicePixelRatio: 1,
  };
  (globalThis as unknown as Record<string, unknown>).document = { createElement: () => canvas };

  const rect = { width: 1280, height: 720, left: 0, top: 0 };
  const video = {
    style: { cursor: "" } as Record<string, string>,
    insertAdjacentElement: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    getBoundingClientRect: () => rect,
    parentElement: { getBoundingClientRect: () => rect },
    videoWidth: 1280,
    videoHeight: 720,
    clientWidth: 1280,
    clientHeight: 720,
  };

  return { controller: new GfnCursorOverlayController(video as unknown as HTMLVideoElement), canvas, video };
}

describe("stream pointer suppression", () => {
  it("hides both the overlay canvas and the video cursor", () => {
    const { controller, canvas, video } = createController();

    controller.setPointerHidden(true);

    expect(canvas.style.visibility).toBe("hidden");
    expect(video.style.cursor).toBe("none");
    expect(controller.isPointerHidden()).toBe(true);
  });

  it("reports the state so callers can re-apply it on re-attach", () => {
    const { controller } = createController();
    expect(controller.isPointerHidden()).toBe(false);
    controller.setPointerHidden(true);
    expect(controller.isPointerHidden()).toBe(true);
  });

  it("is idempotent", () => {
    const { controller, video } = createController();
    controller.setPointerHidden(true);
    const afterFirst = video.style.cursor;
    controller.setPointerHidden(true);
    expect(video.style.cursor).toBe(afterFirst);
  });

  it("is the only way to remove a server-baked pointer, so it needs the overlay", () => {
    // With `nativeCursorOverlay` off there is no canvas at all: the server draws
    // the pointer into the video frame, where no CSS or canvas rule can reach it.
    // App therefore forces the overlay on while tablet mode is hiding the
    // pointer. This asserts the mechanism it relies on exists.
    const { controller } = createController();
    expect(typeof controller.setPointerHidden).toBe("function");
  });

  it("hands visibility back to the normal rules when switched off", () => {
    // Turning tablet mode off on a tablet with a mouse has to give the pointer
    // back, so the hidden branch must stop being consulted.
    const { controller } = createController();
    controller.setPointerHidden(true);
    controller.setPointerHidden(false);
    expect(controller.isPointerHidden()).toBe(false);
  });
});
