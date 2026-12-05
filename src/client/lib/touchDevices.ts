import { isInteractionMode, type InteractionMode } from "@shared/gfn";

/**
 * Touch / tablet capability helpers.
 *
 * The tablet gaps were not one bug. Each helper below covers a separate reason
 * a touch device could not drive the app the way a mouse can:
 *
 *  - mobile browsers zoom the page when a text field smaller than 16px is
 *    focused, and the zoom does not undo itself — the layout slides under the
 *    fixed rail mid-session;
 *  - `100vh` on a tablet browser includes the collapsing toolbar, so dialogs
 *    sized with it lose their footer behind the browser chrome;
 *  - pointer lock and hover reveal assume a hovering mouse and a pointer that
 *    can be captured, neither of which exists on a finger.
 *
 * Kept pure so the decision table is testable without a device.
 */

/** Input modalities that matter for sizing and hover handling. */
export type PointerClass = "coarse" | "fine";

export interface PointerProbe {
  /** `matchMedia("(pointer: coarse)")` */
  coarseMatches?: boolean;
  /** `matchMedia("(any-pointer: coarse)")` — true when *any* available pointer is a finger. */
  anyCoarseMatches?: boolean;
  /** `navigator.maxTouchPoints` — a touch-screen laptop reports > 0. */
  maxTouchPoints?: number;
  /** `matchMedia("(hover: none)")` */
  hoverNoneMatches?: boolean;
}

/**
 * True when the primary pointer is a finger.
 *
 * A touch-screen laptop reports `maxTouchPoints > 0` but keeps a fine primary
 * pointer, so touch points alone must not be enough: the app would grow
 * thumb-sized controls on a desktop. The `pointer: coarse` media query is the
 * authoritative signal, with touch points only as a fallback for browsers that
 * do not answer it.
 */
export function resolvePointerClass(probe: PointerProbe = {}): PointerClass {
  if (probe.coarseMatches === true) return "coarse";
  if (probe.coarseMatches === false) return "fine";
  if ((probe.maxTouchPoints ?? 0) > 0 && probe.hoverNoneMatches === true) return "coarse";
  return "fine";
}

/**
 * Whether the machine has a touchscreen *in addition to* its mouse.
 *
 * This is the distinction the whole touch-screen-laptop report hangs on. Such a
 * device reports `pointer: fine` / `hover: hover`, because its primary pointer
 * is a mouse — so `resolvePointerClass` correctly answers "fine" and every
 * coarse-pointer affordance stayed off. It does report `any-pointer: coarse`
 * and `maxTouchPoints > 0`.
 *
 * Deliberately separate from `resolvePointerClass`: "the primary pointer is a
 * finger" and "there is also a finger available" are different questions, and
 * conflating them would grow desktop-sized controls on a plain mouse machine.
 */
export function detectTouchScreen(probe: PointerProbe = {}): boolean {
  if (probe.anyCoarseMatches === true) return true;
  if (probe.anyCoarseMatches === false) return false;
  // Fallback for engines that do not answer the query: a touch point count is
  // enough on its own to mean "a finger can touch this screen".
  return (probe.maxTouchPoints ?? 0) > 0;
}

/**
 * Reads the live touch-screen capability, tolerating environments without
 * `matchMedia` (Node tests, an embedded webview).
 */
export function detectTouchScreenFromEnvironment(): boolean {
  try {
    if (typeof window === "undefined") return false;
    const hasMatchMedia = typeof window.matchMedia === "function";
    return detectTouchScreen({
      anyCoarseMatches: hasMatchMedia ? window.matchMedia("(any-pointer: coarse)").matches : undefined,
      maxTouchPoints: typeof navigator !== "undefined" ? navigator.maxTouchPoints : 0,
    });
  } catch {
    return false;
  }
}

/**
 * Reads the live pointer class, tolerating environments without `matchMedia`
 * (Node tests, an embedded webview). Defaults to `fine` so nothing changes for
 * code paths that cannot prove a touch device.
 */
export function detectPointerClass(): PointerClass {
  try {
    if (typeof window === "undefined") return "fine";
    const hasMatchMedia = typeof window.matchMedia === "function";
    // `any-pointer: coarse` is deliberately not passed: this function answers
    // "is the *primary* pointer a finger", and a touch-screen laptop must keep
    // answering "no". Use `detectTouchScreenFromEnvironment` for the other
    // question.
    return resolvePointerClass({
      coarseMatches: hasMatchMedia ? window.matchMedia("(pointer: coarse)").matches : undefined,
      maxTouchPoints: typeof navigator !== "undefined" ? navigator.maxTouchPoints : 0,
      hoverNoneMatches: hasMatchMedia ? window.matchMedia("(hover: none)").matches : undefined,
    });
  } catch {
    return "fine";
  }
}

/**
 * Smallest font size that does not trigger the focus zoom in mobile Safari and
 * Chrome on Android. Matches the platform behaviour both engines document.
 */
export const NO_ZOOM_INPUT_FONT_PX = 16;

/**
 * Font size to give a text field so focusing it cannot zoom the page.
 *
 * Returns the declared size untouched when it is already at or above the
 * threshold, so a generously sized field is not shrunk.
 */
export function inputFontSizeForTouch(declaredPx: number): number {
  if (!Number.isFinite(declaredPx) || declaredPx <= 0) return NO_ZOOM_INPUT_FONT_PX;
  return Math.max(declaredPx, NO_ZOOM_INPUT_FONT_PX);
}

/**
 * Whether the layout should use the visual viewport height.
 *
 * The on-screen keyboard shrinks the *visual* viewport only; `100dvh` follows
 * the layout viewport, so a dialog sized with it stays behind the keyboard. A
 * dialog that holds a text field should therefore cap itself to
 * `visualViewport.height` when one is available.
 */
export function shouldFitVisualViewport(hasTextField: boolean, hasVisualViewport: boolean): boolean {
  return hasTextField && hasVisualViewport;
}

/**
 * Motion that must not be used on touch:
 *
 *  - `whileHover` lifts a card on hover; on a tablet the "hover" is the tap
 *    itself, so the card jumps just before the navigation it triggers;
 *  - pointer lock has no meaning for a finger and the browser refuses it, which
 *    surfaced as a permission error in the console mid-session.
 */
export function allowsHoverAffordances(pointerClass: PointerClass): boolean {
  return pointerClass === "fine";
}

export function allowsPointerLock(pointerClass: PointerClass): boolean {
  return pointerClass === "fine";
}

/**
 * Slider / drag handling on touch.
 *
 * `touch-action: none` is required for a custom drag surface (range thumbs,
 * the touch gamepad sticks) but it also disables the page's own scrolling for
 * that element. Applying it to every control — which a blanket `*` rule would
 * do — makes a tablet unable to scroll the settings page by dragging a slider.
 * Scrolling controls keep `pan-y`.
 */
export function touchActionFor(target: "drag-surface" | "scrollable" | "default"): string {
  switch (target) {
    case "drag-surface":
      return "none";
    case "scrollable":
      return "pan-y";
    default:
      return "manipulation";
  }
}

/**
 * Why auto pointer lock / auto fullscreen must be skipped on a tablet.
 *
 * Pointer lock has no meaning for a finger: iPadOS Safari and Android Chrome
 * both refuse it, so every stream start logged a permission failure and the
 * fallback path ran twice before giving up. Fullscreen is worse — on iPadOS it
 * is not available for arbitrary elements at all, and the refusal interrupts
 * the flow that would otherwise have shown the stream. Nothing is lost by
 * skipping: touch input arrives as absolute coordinates from the overlay, so
 * there is no relative-motion pointer to capture.
 */
export function shouldAttemptPointerLock(
  pointerClass: PointerClass,
  options: { alreadyLocked?: boolean } = {},
): boolean {
  if (options.alreadyLocked) return false;
  return allowsPointerLock(pointerClass);
}

/**
 * Stream surfaces must claim the gesture, or the browser's own scroll/pinch
 * handling competes with the on-screen gamepad: a two-finger hold on a stick
 * pans the page instead of driving it.
 *
 * `none` (not `manipulation`) is required because the sticks read continuous
 * pointer moves and any browser gesture arbitration adds drift.
 */
export const STREAM_SURFACE_TOUCH_ACTION = "none";

/**
 * The stream is a fixed full-bleed surface. On a tablet browser the toolbar
 * collapses on scroll, so the layout viewport is taller than what is actually
 * visible; `100vh` leaves a strip of the stream behind the chrome.
 */
export const STREAM_VIEWPORT_HEIGHT = "100dvh";

/**
 * How to read the touch gamepad's default before the user has chosen.
 *
 * Kept for the settings row that can still toggle the gamepad on its own. The
 * interaction mode is the umbrella; this only decides its initial value.
 */
export function resolveTouchGamepadDefault(
  pointerClass: PointerClass,
  stored: boolean | undefined,
): boolean {
  if (typeof stored === "boolean") return stored;
  return pointerClass === "coarse";
}

/**
 * What each interaction mode actually turns on.
 *
 * These are not new subsystems: every flag already existed and can still be
 * reached by hand. The mode is the umbrella that decides which of them are
 * appropriate, so a machine is not left half-configured (touch targets but no
 * way to move the pointer, or a hidden cursor with no touch input behind it).
 */
export interface InteractionCapabilities {
  /**
   * The catalog's per-card buttons (favourite/details) stay on screen instead of
   * appearing on `:hover`.
   *
   * `true` only for `tablet`: a finger cannot hover, so there the buttons were
   * unreachable until a second tap. `hybrid` (タブレットパソコン) has a mouse and
   * keeps the desktop's hover reveal for these as well, and `desktop` never had
   * anything else.
   */
  catalogActionsAlwaysVisible: boolean;
  /**
   * The catalog's launch (play) button is always visible too, on top of the
   * favourite/details pair above.
   *
   * A tablet has nowhere else to launch from, so it keeps the always-on launch
   * button. Tablet PC does not: it has a mouse, so it keeps the desktop
   * behaviour — hover reveals it — and the details view still launches the
   * game.
   */
  catalogLaunchAlwaysVisible: boolean;
  /** Touch-sized targets on top of the desktop layout (44px controls, 16px fields). */
  touchSizedTargets: boolean;
  /** On-screen sticks and buttons. */
  gamepad: boolean;
  /**
   * Hide the mouse pointer drawn over the stream: both the CSS cursor on the
   * video and the `cursor_channel` overlay canvas.
   */
  hidePointer: boolean;
  /**
   * Pointer lock is *allowed*: an explicit gesture (a click on the stream, the
   * sidebar's 「マウスをキャプチャ」, the shortcut) may capture the pointer.
   */
  pointerLock: boolean;
  /**
   * Pointer lock may be taken *without a gesture of its own*.
   *
   * Distinct from {@link InteractionCapabilities.pointerLock} because the two
   * answer different questions, and conflating them is the タブレットパソコン
   * report: a hybrid machine has a mouse, so a lock is legitimate — but the app
   * was also grabbing the pointer on window focus, on the pointer merely
   * entering the stream, and at stream start. On a tablet PC that is driven by
   * touch most of the time, every one of those turned the session into
   * relative-mouse mode while the visitor had not touched the mouse at all
   * (「マウスを操作しなくてもタブを切り替えるとゲーム内のマウスになってしまう」).
   *
   * So: `desktop` captures implicitly, `hybrid` waits for an explicit gesture,
   * `tablet` cannot capture at all.
   */
  autoPointerLock: boolean;
}

/**
 * The mode a machine starts in, before the user picks one.
 *
 * Detection is the same split used for the CSS: `pointer: coarse` means the only
 * pointer is a finger (tablet), `any-pointer: coarse` with a fine primary pointer
 * means a touchscreen *plus* a keyboard and mouse (hybrid), and neither means a
 * plain desktop.
 */
export function detectInteractionMode(
  options: { primaryCoarse?: boolean; hasTouchScreen?: boolean } = {},
): InteractionMode {
  if (options.primaryCoarse === true) return "tablet";
  if (options.hasTouchScreen === true) return "hybrid";
  return "desktop";
}

/**
 * Reads the live mode, tolerating environments without `matchMedia`.
 */
export function detectInteractionModeFromEnvironment(): InteractionMode {
  try {
    if (typeof window === "undefined") return "desktop";
    const hasMatchMedia = typeof window.matchMedia === "function";
    return detectInteractionMode({
      primaryCoarse: hasMatchMedia
        ? window.matchMedia("(pointer: coarse)").matches
        : undefined,
      hasTouchScreen: detectTouchScreenFromEnvironment(),
    });
  } catch {
    return "desktop";
  }
}

/**
 * Resolves what the effective mode should do.
 *
 * A stored choice always wins in every direction: someone with a tablet and a
 * paired mouse can pick `desktop`, and someone who wants the buttons on a plain
 * laptop can pick `tablet`. When there is no valid stored value the device
 * default applies, which is why this takes the detected mode rather than reading
 * the environment itself.
 */
export function resolveInteractionCapabilities(mode: InteractionMode): InteractionCapabilities {
  switch (mode) {
    case "tablet":
      return {
        catalogActionsAlwaysVisible: true,
        catalogLaunchAlwaysVisible: true,
        touchSizedTargets: true,
        gamepad: true,
        hidePointer: true,
        pointerLock: false,
        autoPointerLock: false,
      };
    case "hybrid":
      // Everything touch brings, minus the things that would take the mouse
      // away: the pointer stays, and pointer lock still works.
      return {
        // タブレットパソコン has a mouse, so it keeps the desktop's hover reveal
        // for the card buttons, launch button included.
        catalogActionsAlwaysVisible: false,
        catalogLaunchAlwaysVisible: false,
        touchSizedTargets: true,
        gamepad: false,
        hidePointer: false,
        pointerLock: true,
        // A tablet PC keeps the mouse path (click / sidebar / shortcut) but
        // never captures on its own — that was the "タブを切り替えると" bug.
        autoPointerLock: false,
      };
    case "desktop":
    default:
      return {
        catalogActionsAlwaysVisible: false,
        catalogLaunchAlwaysVisible: false,
        touchSizedTargets: false,
        gamepad: false,
        hidePointer: false,
        pointerLock: true,
        autoPointerLock: true,
      };
  }
}

/**
 * The mode the app should actually run in.
 *
 * `stored` is what the user picked (or migrated from the old boolean); anything
 * unrecognised falls back to detection rather than to `desktop`, so a tablet is
 * never stuck looking like a desktop because of a stale value.
 */
export function resolveInteractionMode(
  stored: unknown,
  detected: InteractionMode,
): InteractionMode {
  return isInteractionMode(stored) ? stored : detected;
}

/**
 * Migrates the previous `tabletModeEnabled` boolean.
 *
 * The switch meant "touch play with the pointer hidden", which is exactly
 * `tablet`. `false` carries no information about intent (it was also the
 * desktop default), so it maps to `undefined` and the device default applies.
 */
export function migrateTabletModeSetting(tabletModeEnabled: boolean | undefined): InteractionMode | undefined {
  return tabletModeEnabled === true ? "tablet" : undefined;
}
