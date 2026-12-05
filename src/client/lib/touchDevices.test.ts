import { describe, expect, it } from "vitest";

import {
  NO_ZOOM_INPUT_FONT_PX,
  allowsHoverAffordances,
  allowsPointerLock,
  detectPointerClass,
  detectTouchScreen,
  detectTouchScreenFromEnvironment,
  inputFontSizeForTouch,
  detectInteractionMode,
  detectInteractionModeFromEnvironment,
  migrateTabletModeSetting,
  resolveInteractionCapabilities,
  resolveInteractionMode,
  resolvePointerClass,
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

describe("interaction mode", () => {
  it("maps desktop to today's presentation", () => {
    // No behaviour change for a machine that has never seen a touchscreen.
    expect(resolveInteractionCapabilities("desktop")).toEqual({
      catalogActionsAlwaysVisible: false,
      catalogLaunchAlwaysVisible: false,
      touchSizedTargets: false,
      gamepad: false,
      hidePointer: false,
      pointerLock: true,
      autoPointerLock: true,
    });
  });

  it("shows the catalog buttons in tablet mode, with the gamepad and no pointer", () => {
    const tablet = resolveInteractionCapabilities("tablet");
    expect(tablet.catalogActionsAlwaysVisible).toBe(true);
    // A tablet has nowhere else to launch from, so the launch button stays too.
    expect(tablet.catalogLaunchAlwaysVisible).toBe(true);
    expect(tablet.gamepad).toBe(true);
    expect(tablet.hidePointer).toBe(true);
    // Pointer lock has no meaning for a finger and both iPadOS and Android
    // refuse it, so tablet mode must not ask.
    expect(tablet.pointerLock).toBe(false);
    // Nothing implicit either, or the mode is only half respected.
    expect(tablet.autoPointerLock).toBe(false);
  });

  it("adds the touch affordances to hybrid without taking the mouse away", () => {
    // The middle case the old boolean could not express: touch-sized targets
    // *and* the keyboard/mouse path that a laptop still uses.
    const hybrid = resolveInteractionCapabilities("hybrid");
    // Requested: in tablet-PC mode neither the favourite/details pair nor the
    // game-start button is on screen all the time. It has a mouse, so it keeps
    // the desktop's hover reveal for both.
    expect(hybrid.catalogActionsAlwaysVisible).toBe(false);
    expect(hybrid.touchSizedTargets).toBe(true);
    expect(hybrid.catalogLaunchAlwaysVisible).toBe(false);
    expect(hybrid.hidePointer).toBe(false);
    expect(hybrid.pointerLock).toBe(true);
    // A touch-screen laptop that has not asked for an on-screen gamepad should
    // not get sticks over its keyboard play.
    expect(hybrid.gamepad).toBe(false);
  });

  it("never captures the pointer implicitly in タブレットパソコン mode", () => {
    // The reported bug: タブレットパソコン モードでマウスを操作していないのに、
    // タブを切り替えるだけでゲーム内マウス(相対マウス)モードになった。The lock
    // is still *allowed* there — the machine has a mouse — but it has to come
    // from a real gesture (a click on the stream, or the sidebar toggle).
    const hybrid = resolveInteractionCapabilities("hybrid");
    expect(hybrid.pointerLock).toBe(true);
    expect(hybrid.autoPointerLock).toBe(false);
    expect(resolveInteractionCapabilities("desktop").autoPointerLock).toBe(true);
    expect(resolveInteractionCapabilities("tablet").autoPointerLock).toBe(false);
  });

  it("keeps hybrid strictly between the other two", () => {
    // Guards the shape of the table rather than individual fields: tablet may
    // take things away from desktop, hybrid may not.
    const desktop = resolveInteractionCapabilities("desktop");
    const hybrid = resolveInteractionCapabilities("hybrid");
    expect(hybrid.pointerLock).toBe(desktop.pointerLock);
    expect(hybrid.hidePointer).toBe(false);
    expect(resolveInteractionCapabilities("tablet").touchSizedTargets).toBe(true);
    expect(hybrid.touchSizedTargets).toBe(true);
  });
});

describe("interaction mode detection", () => {
  it("reads a finger-only pointer as a tablet", () => {
    expect(detectInteractionMode({ primaryCoarse: true, hasTouchScreen: true })).toBe("tablet");
  });

  it("reads a touchscreen plus a mouse as a tablet PC", () => {
    expect(detectInteractionMode({ primaryCoarse: false, hasTouchScreen: true })).toBe("hybrid");
  });

  it("reads no touchscreen as a PC", () => {
    expect(detectInteractionMode({ primaryCoarse: false, hasTouchScreen: false })).toBe("desktop");
    expect(detectInteractionMode()).toBe("desktop");
    expect(detectInteractionModeFromEnvironment()).toBe("desktop");
  });
});

describe("interaction mode persistence", () => {
  it("honours a stored choice in every direction", () => {
    // A tablet with a paired mouse can pick desktop; a laptop can force tablet.
    expect(resolveInteractionMode("desktop", "tablet")).toBe("desktop");
    expect(resolveInteractionMode("tablet", "desktop")).toBe("tablet");
    expect(resolveInteractionMode("hybrid", "desktop")).toBe("hybrid");
  });

  it("falls back to the device when nothing valid is stored", () => {
    // Never `desktop` by accident: a tablet must not be stranded in the
    // mouse-only preset because of a stale or corrupt value.
    expect(resolveInteractionMode(undefined, "tablet")).toBe("tablet");
    expect(resolveInteractionMode("", "hybrid")).toBe("hybrid");
    expect(resolveInteractionMode("nonsense", "tablet")).toBe("tablet");
  });

  it("migrates the old tablet-mode boolean", () => {
    // `true` meant "touch play with the pointer hidden", which is the tablet
    // preset. `false` carried no intent (it was also the desktop default), so it
    // defers to the device instead of pinning the machine to desktop.
    expect(migrateTabletModeSetting(true)).toBe("tablet");
    expect(migrateTabletModeSetting(false)).toBeUndefined();
    expect(migrateTabletModeSetting(undefined)).toBeUndefined();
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

  it("starts such a machine in the hybrid mode, not as a tablet", () => {
    // The important consequence: a touch-screen laptop is not silently turned
    // into a tablet. It keeps its mouse pointer, its hover affordances and
    // pointer lock, and only gains the touch-sized targets.
    const mode = detectInteractionMode({ primaryCoarse: false, hasTouchScreen: true });
    expect(mode).toBe("hybrid");
    const capabilities = resolveInteractionCapabilities(mode);
    expect(capabilities.hidePointer).toBe(false);
    expect(capabilities.pointerLock).toBe(true);
    // Requested for タブレットパソコン: no card button is permanently on the
    // poster there either — the mouse can hover them into existence.
    expect(capabilities.catalogActionsAlwaysVisible).toBe(false);
  });
});
