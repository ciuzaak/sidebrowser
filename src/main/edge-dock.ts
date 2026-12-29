/**
 * edge-dock.ts — Effects executor for the M5 edge-dock feature
 * (extended with dual-monitor shared-edge fade hiding).
 *
 * Consumes EdgeDockEffect values produced by the pure reducer and executes
 * the corresponding side effects (window positioning, opacity fade, dim, IPC).
 *
 * No Electron imports: all platform calls are injected via EdgeDockDeps so that
 * unit tests can run in plain Node without an Electron process.
 */

import type { WindowState } from '@shared/types';
import {
  reduce,
  initialState,
  type EdgeDockConfig,
  type EdgeDockEffect,
  type EdgeDockEvent,
  type EdgeDockState,
  type Rect,
} from './edge-dock-reducer';
import { computeSharedEdgeTriggerRect, interpolateX } from './edge-geometry';

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export type { Rect };

/** Opaque handle returned by setInterval (Node.js / Vitest fake timers). */
export type IntervalHandle = ReturnType<typeof setInterval>;

export interface EdgeDockDeps {
  /** Move the window to the given x coordinate (updates only x; y/width/height preserved by caller). */
  setWindowX: (x: number) => void;
  /** Recover both axes after a monitor is removed or repositioned. */
  setWindowPosition: (x: number, y: number) => void;
  /** Adjust window opacity in [0, 1] for shared-edge fade hide/reveal. */
  setWindowOpacity?: (opacity: number) => void;
  /** Toggle click-through when hidden in place at a shared monitor seam. */
  setWindowIgnoreMouseEvents?: (ignore: boolean) => void;
  /** Return the window's current bounds (needed to compute fromX of REVEAL animations). */
  getWindowBounds: () => Rect;
  /** Apply the dim overlay (DimController.applyDim). */
  applyDim: () => void;
  /** Clear the dim overlay (DimController.clearDim). */
  clearDim: () => void;
  /** Broadcast WindowState to the renderer via IPC. */
  broadcastState: (s: WindowState) => void;
  /** Returns current epoch time in ms. Pass Date.now in production; override in tests. */
  now: () => number;
  /** Injected so tests can substitute a fake-timer-aware version. */
  setInterval: (cb: () => void, ms: number) => IntervalHandle;
  /** Injected so tests can clear fake-timer intervals. */
  clearInterval: (h: IntervalHandle) => void;
  /**
   * Configuration getter; invoked once per `dispatch()` call so live settings
   * changes from `settingsStore.onChanged` are reflected on the very next event.
   */
  config: () => EdgeDockConfig;
}

// ---------------------------------------------------------------------------
// EdgeDock — effects executor
// ---------------------------------------------------------------------------

interface AnimState {
  handle: IntervalHandle;
}

export class EdgeDock {
  private state: EdgeDockState = initialState();
  private anim: AnimState | null = null;
  private currentOpacity = 1;
  private leaveDuringReveal = false;

  constructor(private readonly deps: EdgeDockDeps) {}

  dispatch(event: EdgeDockEvent): void {
    // The reducer deliberately finishes a reveal before hiding again. The
    // watcher only emits one leave per crossing, so replay it if still outside.
    if (this.state.kind === 'REVEALING' && event.type === 'MOUSE_LEAVE') {
      this.leaveDuringReveal = true;
    }
    if (event.type === 'MOUSE_ENTER') this.leaveDuringReveal = false;
    const replayLeave = event.type === 'ANIM_DONE' && this.leaveDuringReveal;
    const { nextState, effects } = reduce(this.state, event, this.deps.config());
    this.state = nextState;
    if (nextState.kind !== 'REVEALING') this.leaveDuringReveal = false;
    for (const fx of effects) this.runEffect(fx);
    if (replayLeave) this.dispatch({ type: 'MOUSE_LEAVE' });
  }

  getState(): EdgeDockState {
    return this.state;
  }

  /** True when currently hidden in place at a shared dual-monitor seam. */
  isFadeHidden(): boolean {
    return (
      (this.state.kind === 'HIDDEN_LEFT' || this.state.kind === 'HIDDEN_RIGHT') &&
      this.state.mode === 'fade'
    );
  }

  /**
   * Cursor hit-test rect for CursorWatcher: when hidden in 'fade' mode at a
   * shared monitor seam, only the narrow edge strip triggers reveal (never
   * the full 393px transparent window area underneath).
   */
  getHitBounds(): Rect {
    const bounds = this.deps.getWindowBounds();
    if (!this.isFadeHidden()) return bounds;
    const state = this.state as { kind: 'HIDDEN_LEFT' | 'HIDDEN_RIGHT'; workArea: Rect };
    const side = state.kind === 'HIDDEN_LEFT' ? 'left' : 'right';
    return computeSharedEdgeTriggerRect(bounds, state.workArea, side, this.deps.config().triggerStripPx);
  }

  /** Persist the visible position, never an animation frame on an adjacent display. */
  getVisibleBounds(): Rect {
    const bounds = this.deps.getWindowBounds();
    const state = this.state;
    if (state.kind === 'DOCKED_NONE' || state.kind === 'DOCKED_LEFT' || state.kind === 'DOCKED_RIGHT') return bounds;
    if (state.mode === 'fade') return bounds;
    const side = state.kind === 'HIDING' || state.kind === 'REVEALING'
      ? state.side : state.kind === 'HIDDEN_LEFT' ? 'left' : 'right';
    return { ...bounds, x: side === 'left' ? state.workArea.x : state.workArea.x + state.workArea.width - bounds.width };
  }

  dispose(): void {
    this.cancelAnim();
  }

  /** A second launch should also interrupt a hide already in progress. */
  forceRevealIfHidden(): void {
    const k = this.state.kind;
    if (k === 'HIDDEN_LEFT' || k === 'HIDDEN_RIGHT' || k === 'HIDING' || k === 'REVEALING') {
      this.dispatch({ type: 'MOUSE_ENTER' });
    }
  }

  private runEffect(fx: EdgeDockEffect): void {
    switch (fx.type) {
      case 'APPLY_DIM':
        this.deps.applyDim();
        return;

      case 'CLEAR_DIM':
        this.deps.clearDim();
        return;

      case 'ANIM_HIDE':
      case 'ANIM_REVEAL':
        this.startAnim(fx.targetX, fx.ms);
        return;

      case 'FADE_HIDE':
        this.startFade(0, fx.ms, true);
        return;

      case 'FADE_REVEAL':
        this.startFade(1, fx.ms, false);
        return;

      case 'ANIM_CANCEL':
        this.cancelAnim();
        return;

      case 'SNAP_TO_CENTER':
        this.deps.setWindowPosition(
          fx.workArea.x + Math.max(0, (fx.workArea.width - fx.windowWidth) / 2),
          fx.workArea.y + Math.max(0, (fx.workArea.height - this.deps.getWindowBounds().height) / 2),
        );
        return;

      case 'BROADCAST_STATE':
        this.deps.broadcastState({ docked: fx.docked, hidden: fx.hidden, dimmed: fx.dimmed });
        return;

      default:
        assertNever(fx);
    }
  }

  private startAnim(targetX: number, ms: number): void {
    // Always cancel any running animation first (defensive)
    this.cancelAnim();

    if (ms === 0) {
      // Instant: skip interval, move immediately, notify state machine
      this.deps.setWindowX(targetX);
      this.dispatch({ type: 'ANIM_DONE' });
      return;
    }

    const fromX = this.deps.getWindowBounds().x;
    const startedAt = this.deps.now();

    const handle = this.deps.setInterval(() => {
      const elapsed = this.deps.now() - startedAt;
      const t = Math.min(1, elapsed / ms);
      this.deps.setWindowX(interpolateX(fromX, targetX, t));
      if (t >= 1) {
        this.cancelAnim();
        this.dispatch({ type: 'ANIM_DONE' });
      }
    }, 16);

    this.anim = { handle };
  }

  private startFade(targetOpacity: number, ms: number, hiding: boolean): void {
    this.cancelAnim();
    const setOpacity = (v: number): void => {
      const clamped = Math.max(0, Math.min(1, v));
      this.currentOpacity = clamped;
      this.deps.setWindowOpacity?.(clamped);
    };

    // On reveal, restore mouse interactivity immediately so the window can be clicked.
    if (!hiding) {
      this.deps.setWindowIgnoreMouseEvents?.(false);
    }

    if (ms === 0) {
      setOpacity(targetOpacity);
      if (hiding) this.deps.setWindowIgnoreMouseEvents?.(true);
      this.dispatch({ type: 'ANIM_DONE' });
      return;
    }

    const fromOpacity = this.currentOpacity;
    const startedAt = this.deps.now();

    const handle = this.deps.setInterval(() => {
      const elapsed = this.deps.now() - startedAt;
      const t = Math.min(1, elapsed / ms);
      setOpacity(interpolateX(fromOpacity, targetOpacity, t));
      if (t >= 1) {
        this.cancelAnim();
        if (hiding) this.deps.setWindowIgnoreMouseEvents?.(true);
        this.dispatch({ type: 'ANIM_DONE' });
      }
    }, 16);

    this.anim = { handle };
  }

  private cancelAnim(): void {
    if (this.anim) {
      this.deps.clearInterval(this.anim.handle);
      this.anim = null;
    }
  }
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

function assertNever(x: never): never {
  throw new Error(`Unhandled effect: ${JSON.stringify(x)}`);
}
