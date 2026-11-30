import { describe, expect, it } from "vitest";

import {
  NO_ZOOM_INPUT_FONT_PX,
  allowsHoverAffordances,
  allowsPointerLock,
  detectPointerClass,
  detectTouchScreen,
  detectTouchScreenFromEnvironment,
  inputFontSizeForTouch,
  isTabletModeActive,
  resolvePointerClass,
  resolveTabletMode,
  resolveTouchGamepadDefault,
  shouldAttemptPointerLock,
  shouldFitVisualViewport,
  touchActionFor,
} from "./touchDevices";

/**
 * The tablet report was not one bug. A finger broke four assumptions the shell
 * made about a mouse, and each has its own decision to get right. These tests
 * pin the decisions down; the CSS half lives in `styles.tablet.test.ts`.
 */

describe("pointer class", () => {
  it("trusts the coarse media query over the touch point count", () => {
    // An iPad reports both.
    expect(resolvePointerClass({ coarseMatches: true, maxTouchPoints: 5 })).toBe("coarse");
  });

  it("does not treat a touch-screen laptop as coarse", () => {
    // A fine primary pointer with a touchscreen still means the desktop
    // presentation: growing every control to 44px there would be a regression.
    expect(resolvePointerClass({ coarseMatches: false, maxTouchPoints: 10 })).toBe("fine");
  });

  it("falls back to hover capability when the pointer query is unanswered", () => {
    expect(resolvePointerClass({ maxTouchPoints: 5, hoverNoneMatches: true })).toBe("coarse");
    expect(resolvePointerClass({ maxTouchPoints: 5, hoverNoneMatches: false })).toBe("fine");
  });

  it("assumes a fine pointer when nothing is known", () => {
    // Node, a webview without matchMedia, an ancient browser: do not touch the
    // desktop layout on a guess.
    expect(resolvePointerClass()).toBe("fine");
    expect(detectPointerClass()).toBe("fine");
  });
});

describe("focus zoom", () => {
  it("uses the platform threshold", () => {
    expect(NO_ZOOM_INPUT_FONT_PX).toBe(16);
  });

  it("lifts the sizes the shell actually declares", () => {
    // `.app-header-search-input` is 0.8rem = 12.8px at a 16px root.
    expect(inputFontSizeForTouch(0.8 * 16)).toBe(16);
    // 0.7rem, the smallest field size in the sheet.
    expect(inputFontSizeForTouch(0.7 * 16)).toBe(16);
  });

  it("never shrinks a field that is already large enough", () => {
    expect(inputFontSizeForTouch(20)).toBe(20);
  });

  it("recovers from a nonsense size instead of emitting NaN", () => {
    expect(inputFontSizeForTouch(Number.NaN)).toBe(16);
    expect(inputFontSizeForTouch(0)).toBe(16);
  });
});

describe("stream input", () => {
  it("refuses pointer lock on a coarse pointer", () => {
    // Both iPadOS Safari and Android Chrome refuse it, so requesting it only
    // logged a permission failure and ran the fallback twice.
    expect(allowsPointerLock("coarse")).toBe(false);
    expect(shouldAttemptPointerLock("coarse")).toBe(false);
  });

  it("keeps pointer lock on a desktop", () => {
    expect(allowsPointerLock("fine")).toBe(true);
    expect(shouldAttemptPointerLock("fine")).toBe(true);
  });

  it("still skips when the pointer is already locked", () => {
    expect(shouldAttemptPointerLock("fine", { alreadyLocked: true })).toBe(false);
  });

  it("drops hover-only affordances on touch", () => {
    // `whileHover` lifts a card; on a tablet the tap *is* the hover, so the
    // card jumps just before the navigation it triggers.
    expect(allowsHoverAffordances("coarse")).toBe(false);
    expect(allowsHoverAffordances("fine")).toBe(true);
  });
});

describe("gesture ownership", () => {
  it("claims the gesture only on surfaces that read pointer moves", () => {
    expect(touchActionFor("drag-surface")).toBe("none");
  });

  it("leaves scrolling and pinch zoom alone everywhere else", () => {
    // An ancestor's `touch-action: none` cannot be undone by a descendant, so
    // a blanket rule would make the settings pane unscrollable on a tablet.
    expect(touchActionFor("scrollable")).toBe("pan-y");
    expect(touchActionFor("default")).toBe("manipulation");
    expect(touchActionFor("default")).not.toBe("none");
  });
});

describe("on-screen gamepad default", () => {
  it("is on for a tablet that has never chosen", () => {
    expect(resolveTouchGamepadDefault("coarse", undefined)).toBe(true);
  });

  it("stays off for a desktop that has never chosen", () => {
    expect(resolveTouchGamepadDefault("fine", undefined)).toBe(false);
  });

  it("honours an explicit choice in both directions", () => {
    // A tablet user who turned the gamepad off must not find it back on after
    // a reload; a desktop user may turn it on deliberately.
    expect(resolveTouchGamepadDefault("coarse", false)).toBe(false);
    expect(resolveTouchGamepadDefault("fine", true)).toBe(true);
  });
});

describe("visual viewport", () => {
  it("fits a text-field dialog to the visual viewport", () => {
    // The on-screen keyboard shrinks the visual viewport only; `100dvh` follows
    // the layout viewport, so the field would sit behind the keyboard.
    expect(shouldFitVisualViewport(true, true)).toBe(true);
  });

  it("leaves a dialog without a text field on the layout viewport", () => {
    expect(shouldFitVisualViewport(false, true)).toBe(false);
  });

  it("degrades safely where the API is missing", () => {
    expect(shouldFitVisualViewport(true, false)).toBe(false);
  });
});

describe("tablet mode", () => {
  it("turns on the gamepad and pointer suppression together", () => {
    // Both are the same switch so they cannot drift apart: showing touch sticks
    // while a mouse pointer stays stuck on the video is exactly the state the
    // report was about.
    expect(resolveTabletMode("fine", true)).toEqual({ gamepad: true, hidePointer: true });
  });

  it("turns both off again, including on a tablet", () => {
    // A tablet with a paired mouse is a real configuration; an explicit `false`
    // has to give the pointer back.
    expect(resolveTabletMode("coarse", false)).toEqual({ gamepad: false, hidePointer: false });
  });

  it("defaults on for a touch-first device that never chose", () => {
    expect(resolveTabletMode("coarse", undefined)).toEqual({ gamepad: true, hidePointer: true });
  });

  it("defaults off for a desktop that never chose", () => {
    // The desktop keeps its mouse pointer and its hover affordances.
    expect(resolveTabletMode("fine", undefined)).toEqual({ gamepad: false, hidePointer: false });
    expect(isTabletModeActive("fine", undefined)).toBe(false);
  });

  it("agrees with the standalone gamepad default", () => {
    // Two resolvers on the same question must not disagree, or the settings row
    // and the actual overlay would show different things.
    for (const pointer of ["coarse", "fine"] as const) {
      expect(resolveTabletMode(pointer, undefined).gamepad).toBe(
        resolveTouchGamepadDefault(pointer, undefined),
      );
    }
  });
});


describe("touch-screen laptop", () => {
  /**
   * The reported machine: a laptop with a touchscreen and a trackpad. It reports
   * `pointer: fine` / `hover: hover` because its primary pointer is a mouse, so
   * every coarse-pointer affordance stayed off even though a finger could reach
   * the screen.
   */
  const HYBRID = { coarseMatches: false, anyCoarseMatches: true, maxTouchPoints: 10 };

  it("is not classified as coarse, so the desktop layout is not inflated", () => {
    // Growing every control to 44px on a machine whose main input is a mouse
    // would be the opposite regression.
    expect(resolvePointerClass(HYBRID)).toBe("fine");
  });

  it("is still detected as having a touchscreen", () => {
    expect(detectTouchScreen(HYBRID)).toBe(true);
  });

  it("is not confused with a plain desktop", () => {
    expect(detectTouchScreen({ coarseMatches: false, anyCoarseMatches: false, maxTouchPoints: 0 })).toBe(false);
  });

  it("is detected from the touch point count when the query is unanswered", () => {
    expect(detectTouchScreen({ maxTouchPoints: 10 })).toBe(true);
    expect(detectTouchScreen({})).toBe(false);
  });

  it("trusts an explicit negative from the engine", () => {
    // A webview that answers `any-pointer: coarse: false` must not be treated as
    // touch-capable just because it reports a stray touch point.
    expect(detectTouchScreen({ anyCoarseMatches: false, maxTouchPoints: 5 })).toBe(false);
  });

  it("detects nothing in Node, where nothing can be touched", () => {
    expect(detectTouchScreenFromEnvironment()).toBe(false);
  });

  it("keeps tablet mode off until the user asks for it", () => {
    // The important consequence: a touch-screen laptop is not silently turned
    // into a tablet. It keeps its mouse pointer and its hover affordances; the
    // touch affordances are additive via CSS, and tablet mode is opt-in.
    const pointerClass = resolvePointerClass(HYBRID);
    expect(resolveTabletMode(pointerClass, undefined)).toEqual({
      gamepad: false,
      hidePointer: false,
    });
    expect(resolveTabletMode(pointerClass, true)).toEqual({ gamepad: true, hidePointer: true });
  });
});
