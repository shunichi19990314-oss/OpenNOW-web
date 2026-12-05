import { describe, expect, it } from "vitest";

import {
  mayAutoAcquirePointerLock,
  wasPointerLockTakenByFocusChange,
} from "./pointerLockPolicy";

/**
 * 「タブレットパソコンモードにしてマウスを操作しなくてもタブを切り替えると
 * ゲーム内のマウスになってしまいます」
 *
 * The session went into relative-mouse mode on a plain tab switch. In
 * タブレットパソコン (hybrid) mode pointer lock stays *available* — the machine
 * has a mouse — so nothing stopped `window:focus` from requesting it, and the
 * request needs no gesture to succeed once the document has focus.
 */
describe("pointer lock triggers", () => {
  it("does not capture on a bare focus change", () => {
    // The reported bug: switch away from the tab and back, touch nothing, and
    // the game starts drawing its in-game cursor.
    expect(mayAutoAcquirePointerLock("focus", { resumeAfterFocusChange: false })).toBe(false);
    expect(mayAutoAcquirePointerLock("focus")).toBe(false);
  });

  it("restores a capture the browser took away", () => {
    // Leaving the tab while captured is not a release: coming back should put
    // the visitor back where they were, not drop them out of mouse look.
    expect(mayAutoAcquirePointerLock("focus", { resumeAfterFocusChange: true })).toBe(true);
  });

  it("captures on real gestures", () => {
    expect(mayAutoAcquirePointerLock("click")).toBe(true);
    expect(mayAutoAcquirePointerLock("pointer-entry")).toBe(true);
    expect(mayAutoAcquirePointerLock("pointer-move")).toBe(true);
    expect(mayAutoAcquirePointerLock("stream-start")).toBe(true);
  });
});

describe("who released the lock", () => {
  it("treats a hidden document as the browser taking it", () => {
    // Tab switch: `pointerlockchange` fires while the document is already
    // hidden, which is why the resume flag has to be captured there rather than
    // inferred later.
    expect(wasPointerLockTakenByFocusChange({ hidden: true })).toBe(true);
  });

  it("treats an unfocused window as the browser taking it", () => {
    // Alt-tab to another window leaves the tab visible.
    expect(wasPointerLockTakenByFocusChange({ unfocused: true })).toBe(true);
  });

  it("treats a visible, focused document as a deliberate release", () => {
    // Escape, the sidebar toggle, or the shortcut: the visitor gave the lock up
    // on purpose and the next focus must not silently restore it.
    expect(wasPointerLockTakenByFocusChange({ hidden: false, unfocused: false })).toBe(false);
    expect(wasPointerLockTakenByFocusChange({})).toBe(false);
  });
});

/**
 * The decision table above is only worth anything if the client actually asks
 * it. These pin the wiring: every implicit trigger passes a named reason, and
 * the implicit path is guarded by the mode.
 */
describe("client wiring", () => {
  it("routes every automatic acquisition through the policy", async () => {
    const { readFileSync } = await import("node:fs");
    const source = readFileSync(
      new URL("../platforms/gfn/webrtcClient.ts", import.meta.url),
      "utf8",
    );
    // No bare calls left: a trigger without a reason is exactly the ambiguity
    // that produced the bug.
    expect(source).not.toMatch(/tryAutoLock\(\s*\)/);
    for (const trigger of ["focus", "pointer-entry", "pointer-move"]) {
      expect(source).toContain(`tryAutoLock("${trigger}")`);
    }
    // The implicit path has to consult the mode too, or hybrid would still
    // capture at stream start / after a focus restore.
    expect(source).toContain("shouldAutoAttemptPointerLock()");
    expect(source).toContain("autoPointerLockEnabled");
  });
});
