/**
 * When auto pointer lock may be acquired.
 *
 * Pointer lock captures the OS cursor and puts the session into relative-mouse
 * mode — in game terms, the title starts drawing its own in-game cursor. That is
 * the right thing after a real mouse gesture on the stream, and the wrong thing
 * after anything else.
 *
 * The regression this exists for: `window:focus` was treated as a capture
 * gesture. Switching tabs and coming back therefore locked the pointer with no
 * mouse use at all, which surfaced as 「マウスを操作しなくてもタブを切り替えると
 * ゲーム内のマウスになってしまう」 in タブレットパソコン (hybrid) mode — a mode
 * that keeps pointer lock *available* because the machine has a mouse, but where
 * the session is often driven by touch or a gamepad.
 *
 * Kept pure so the trigger table can be tested without a DOM.
 */

export type PointerLockTrigger =
  /** `window:focus` — the tab or window regained focus. */
  | "focus"
  /** The cursor entered the stream surface (`mouseenter` / document pointer entry). */
  | "pointer-entry"
  /** The cursor moved over the stream surface. */
  | "pointer-move"
  /** The visitor clicked the stream surface. */
  | "click"
  /** The input channel handshake completed and the stream is ready. */
  | "stream-start";

export interface PointerLockTriggerState {
  /**
   * True when the *browser* dropped the lock because the window lost
   * focus/visibility, i.e. the visitor had a capture going and only left the tab
   * for a moment.
   *
   * Deliberately not "the visitor used the mouse at some point earlier": a lock
   * released with Escape, the sidebar, or a shortcut is a deliberate release and
   * must not be undone by the next focus event.
   */
  resumeAfterFocusChange?: boolean;
}

/**
 * Only a real mouse gesture, or restoring a capture that focus interruption
 * took away, may acquire the lock.
 */
export function mayAutoAcquirePointerLock(
  trigger: PointerLockTrigger,
  state: PointerLockTriggerState = {},
): boolean {
  switch (trigger) {
    case "focus":
      // A tab switch is not a mouse gesture. Focus may restore the capture the
      // visitor already had, and nothing else.
      return state.resumeAfterFocusChange === true;
    case "pointer-entry":
    case "pointer-move":
    case "click":
    case "stream-start":
      return true;
    default:
      return false;
  }
}

/**
 * Whether the browser (rather than the app or the visitor) is responsible for a
 * pointer-lock release, judged from the document state at the moment
 * `pointerlockchange` fires.
 *
 * Both signals mean the same thing here: the page is no longer the focused,
 * visible surface, so pointer lock was taken away rather than given up.
 */
export function wasPointerLockTakenByFocusChange(state: {
  hidden?: boolean;
  unfocused?: boolean;
}): boolean {
  return state.hidden === true || state.unfocused === true;
}
