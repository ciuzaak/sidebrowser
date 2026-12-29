/**
 * edge-dock-reducer.ts — Pure state machine for the M5 edge-dock feature
 * (extended with dual-monitor shared-edge fade hiding).
 *
 * No Electron imports; zero side effects. All side effects are described as
 * EdgeDockEffect values and executed by edge-dock.ts.
 */

import { computeDockedSide, computeHideMode, type DockHideMode } from './edge-geometry';

// ---------------------------------------------------------------------------
// Shared geometry type (Electron's Rectangle is structurally compatible)
// ---------------------------------------------------------------------------

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

export type EdgeDockState =
  | { kind: 'DOCKED_NONE'; workArea: Rect | null; dimmed: boolean }
  | { kind: 'DOCKED_LEFT' | 'DOCKED_RIGHT'; workArea: Rect; dimmed: boolean; mode?: DockHideMode }
  | { kind: 'HIDING' | 'REVEALING'; side: 'left' | 'right'; workArea: Rect; dimmed: boolean; mode?: DockHideMode }
  | { kind: 'HIDDEN_LEFT' | 'HIDDEN_RIGHT'; workArea: Rect; dimmed: boolean; mode?: DockHideMode };

/** Stable initial value; bootstrap should dispatch WINDOW_MOVED immediately after to seed workArea. */
export function initialState(): EdgeDockState {
  return { kind: 'DOCKED_NONE', workArea: null, dimmed: false };
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

export type EdgeDockEvent =
  | { type: 'MOUSE_LEAVE' }
  | { type: 'MOUSE_ENTER' }
  | { type: 'WINDOW_MOVED'; bounds: Rect; workArea: Rect; displayBounds?: Rect[] }
  | { type: 'CONFIG_CHANGED' }
  | {
      type: 'DISPLAY_CHANGED';
      bounds: Rect;
      /** Always populated: the matched display workArea (onscreen) or nearest display workArea (offscreen). */
      workArea: Rect;
      /** true when bounds do not lie inside any display workArea. */
      offscreen: boolean;
    }
  | { type: 'ANIM_DONE' };

// ---------------------------------------------------------------------------
// Effects
// ---------------------------------------------------------------------------

export type EdgeDockEffect =
  | { type: 'APPLY_DIM' }
  | { type: 'CLEAR_DIM' }
  | { type: 'ANIM_HIDE'; side: 'left' | 'right'; targetX: number; ms: number }
  | { type: 'ANIM_REVEAL'; side: 'left' | 'right'; targetX: number; ms: number }
  | { type: 'FADE_HIDE'; side: 'left' | 'right'; ms: number }
  | { type: 'FADE_REVEAL'; side: 'left' | 'right'; ms: number }
  | { type: 'ANIM_CANCEL' }
  | { type: 'SNAP_TO_CENTER'; workArea: Rect; windowWidth: number }
  | { type: 'BROADCAST_STATE'; docked: 'left' | 'right' | null; hidden: boolean; dimmed: boolean };

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

export interface EdgeDockConfig {
  edgeThresholdPx: number;
  animationMs: number;
  triggerStripPx: number;
  windowWidth: number;
  enabled: boolean;
  /** When true, docking at a shared dual-monitor edge hides by fading in place. */
  hideAtSharedEdge?: boolean;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function sideFromKind(kind: 'DOCKED_LEFT' | 'DOCKED_RIGHT' | 'HIDDEN_LEFT' | 'HIDDEN_RIGHT'): 'left' | 'right' {
  return kind === 'DOCKED_LEFT' || kind === 'HIDDEN_LEFT' ? 'left' : 'right';
}

function dockedKindFromSide(side: 'left' | 'right'): 'DOCKED_LEFT' | 'DOCKED_RIGHT' {
  return side === 'left' ? 'DOCKED_LEFT' : 'DOCKED_RIGHT';
}

function hiddenKindFromSide(side: 'left' | 'right'): 'HIDDEN_LEFT' | 'HIDDEN_RIGHT' {
  return side === 'left' ? 'HIDDEN_LEFT' : 'HIDDEN_RIGHT';
}

function modeOf(state: { mode?: DockHideMode }): DockHideMode {
  return state.mode ?? 'slide';
}

/** targetX for ANIM_HIDE effect */
function hideTargetX(side: 'left' | 'right', workArea: Rect, cfg: EdgeDockConfig): number {
  if (side === 'left') {
    return workArea.x - cfg.windowWidth + cfg.triggerStripPx;
  }
  return workArea.x + workArea.width - cfg.triggerStripPx;
}

/** targetX for ANIM_REVEAL effect (= docked position) */
function revealTargetX(side: 'left' | 'right', workArea: Rect, cfg: EdgeDockConfig): number {
  if (side === 'left') {
    return workArea.x;
  }
  return workArea.x + workArea.width - cfg.windowWidth;
}

function broadcast(
  docked: 'left' | 'right' | null,
  hidden: boolean,
  dimmed: boolean,
): EdgeDockEffect {
  return { type: 'BROADCAST_STATE', docked, hidden, dimmed };
}

function hideEffect(side: 'left' | 'right', workArea: Rect, cfg: EdgeDockConfig, mode: DockHideMode): EdgeDockEffect {
  return mode === 'fade'
    ? { type: 'FADE_HIDE', side, ms: cfg.animationMs }
    : { type: 'ANIM_HIDE', side, targetX: hideTargetX(side, workArea, cfg), ms: cfg.animationMs };
}

function revealEffect(
  side: 'left' | 'right',
  workArea: Rect,
  cfg: EdgeDockConfig,
  mode: DockHideMode,
  ms = cfg.animationMs,
): EdgeDockEffect {
  return mode === 'fade'
    ? { type: 'FADE_REVEAL', side, ms }
    : { type: 'ANIM_REVEAL', side, targetX: revealTargetX(side, workArea, cfg), ms };
}

// ---------------------------------------------------------------------------
// Reducer
// ---------------------------------------------------------------------------

export function reduce(
  state: EdgeDockState,
  event: EdgeDockEvent,
  cfg: EdgeDockConfig,
): { nextState: EdgeDockState; effects: EdgeDockEffect[] } {
  if (event.type === 'CONFIG_CHANGED') {
    if (state.kind === 'DOCKED_NONE') return { nextState: state, effects: [] };
    const mode = modeOf(state);
    const shouldRelease = !cfg.enabled || (mode === 'fade' && !cfg.hideAtSharedEdge);
    const side = state.kind === 'HIDING' || state.kind === 'REVEALING'
      ? state.side : sideFromKind(state.kind);
    if (!shouldRelease) {
      // A preset change in a different window can shrink a hidden window
      // past its trigger strip. Replace stale slide targets immediately.
      if (mode === 'slide' && state.kind !== 'DOCKED_LEFT' && state.kind !== 'DOCKED_RIGHT') {
        const fx = state.kind === 'REVEALING'
          ? revealEffect(side, state.workArea, cfg, mode, 0)
          : hideEffect(side, state.workArea, { ...cfg, animationMs: 0 }, mode);
        return { nextState: state, effects: [fx] };
      }
      return { nextState: state, effects: [] };
    }
    const effects: EdgeDockEffect[] = [
      { type: 'ANIM_CANCEL' },
      { type: 'CLEAR_DIM' },
      broadcast(null, false, false),
    ];
    if (state.kind !== 'DOCKED_LEFT' && state.kind !== 'DOCKED_RIGHT') {
      effects.push(revealEffect(side, state.workArea, cfg, mode, 0));
    }
    return {
      nextState: { kind: 'DOCKED_NONE', workArea: state.workArea, dimmed: false },
      effects,
    };
  }

  // Edge-dock disabled: window-positioning behavior is off, but the dim
  // (mouse-leave / mouse-enter) feature is independent and must keep working.
  if (!cfg.enabled) {
    if (event.type !== 'MOUSE_LEAVE' && event.type !== 'MOUSE_ENTER' && event.type !== 'DISPLAY_CHANGED') {
      return { nextState: state, effects: [] };
    }
    if (state.kind !== 'DOCKED_NONE') {
      const wa = 'workArea' in state ? state.workArea : null;
      state = { kind: 'DOCKED_NONE', workArea: wa, dimmed: state.dimmed };
    }
  }

  const { kind } = state;

  switch (event.type) {
    // -----------------------------------------------------------------------
    case 'MOUSE_LEAVE': {
      if (kind === 'DOCKED_NONE') {
        const nextState: EdgeDockState = { ...state, kind: 'DOCKED_NONE', dimmed: true };
        return {
          nextState,
          effects: [
            { type: 'APPLY_DIM' },
            broadcast(null, false, true),
          ],
        };
      }

      if (kind === 'DOCKED_LEFT' || kind === 'DOCKED_RIGHT') {
        const side = sideFromKind(kind);
        const workArea = state.workArea;
        const mode = modeOf(state);
        const nextState: EdgeDockState = {
          kind: 'HIDING',
          side,
          workArea,
          dimmed: true,
          ...(mode === 'fade' ? { mode } : {}),
        };
        const effects: EdgeDockEffect[] = [
          { type: 'APPLY_DIM' },
          broadcast(side, false, true),
          hideEffect(side, workArea, cfg, mode),
        ];
        return { nextState, effects };
      }

      if (kind === 'REVEALING') {
        // spec §10: ignore MOUSE_LEAVE during animation
        return { nextState: state, effects: [] };
      }

      // HIDING, HIDDEN_LEFT, HIDDEN_RIGHT: no valid transition for MOUSE_LEAVE
      return { nextState: state, effects: [] };
    }

    // -----------------------------------------------------------------------
    case 'MOUSE_ENTER': {
      if (kind === 'DOCKED_NONE') {
        const nextState: EdgeDockState = { ...state, kind: 'DOCKED_NONE', dimmed: false };
        return {
          nextState,
          effects: [
            { type: 'CLEAR_DIM' },
            broadcast(null, false, false),
          ],
        };
      }

      if (kind === 'DOCKED_LEFT' || kind === 'DOCKED_RIGHT') {
        const side = sideFromKind(kind);
        const nextState: EdgeDockState = { ...state, dimmed: false };
        return {
          nextState,
          effects: [
            { type: 'CLEAR_DIM' },
            broadcast(side, false, false),
          ],
        };
      }

      if (kind === 'HIDING') {
        const { side, workArea } = state;
        const mode = modeOf(state);
        const nextState: EdgeDockState = {
          kind: 'REVEALING',
          side,
          workArea,
          dimmed: false,
          ...(mode === 'fade' ? { mode } : {}),
        };
        const effects: EdgeDockEffect[] = [
          { type: 'ANIM_CANCEL' },
          { type: 'CLEAR_DIM' },
          revealEffect(side, workArea, cfg, mode),
          broadcast(side, false, false),
        ];
        return { nextState, effects };
      }

      if (kind === 'HIDDEN_LEFT' || kind === 'HIDDEN_RIGHT') {
        const side = sideFromKind(kind);
        const { workArea } = state;
        const mode = modeOf(state);
        const nextState: EdgeDockState = {
          kind: 'REVEALING',
          side,
          workArea,
          dimmed: false,
          ...(mode === 'fade' ? { mode } : {}),
        };
        const effects: EdgeDockEffect[] = [
          { type: 'CLEAR_DIM' },
          revealEffect(side, workArea, cfg, mode),
          broadcast(side, false, false),
        ];
        return { nextState, effects };
      }

      if (kind === 'REVEALING') {
        // Already revealing — no-op (idempotent)
        return { nextState: state, effects: [] };
      }

      return { nextState: state, effects: [] };
    }

    // -----------------------------------------------------------------------
    case 'ANIM_DONE': {
      if (kind === 'HIDING') {
        const { side, workArea, dimmed } = state;
        const mode = modeOf(state);
        const nextState: EdgeDockState = {
          kind: hiddenKindFromSide(side),
          workArea,
          dimmed,
          ...(mode === 'fade' ? { mode } : {}),
        };
        return {
          nextState,
          effects: [broadcast(side, true, dimmed)],
        };
      }

      if (kind === 'REVEALING') {
        const { side, workArea, dimmed } = state;
        const mode = modeOf(state);
        const nextState: EdgeDockState = {
          kind: dockedKindFromSide(side),
          workArea,
          dimmed,
          ...(mode === 'fade' ? { mode } : {}),
        };
        // No effects: renderer already has correct state from REVEALING entry broadcast.
        return { nextState, effects: [] };
      }

      // Unexpected ANIM_DONE in other states — guard
      return { nextState: state, effects: [] };
    }

    // -----------------------------------------------------------------------
    case 'WINDOW_MOVED': {
      const { bounds, workArea: newWorkArea } = event;

      // Ignore programmatic animation moves and the deliberately offscreen/hidden position.
      if (kind === 'HIDING' || kind === 'REVEALING' || kind === 'HIDDEN_LEFT' || kind === 'HIDDEN_RIGHT') {
        return { nextState: state, effects: [] };
      }

      const rawSide = computeDockedSide(bounds, newWorkArea, cfg.edgeThresholdPx);
      const mode = rawSide
        ? computeHideMode(
            bounds,
            newWorkArea,
            rawSide,
            cfg.triggerStripPx,
            event.displayBounds,
            Boolean(cfg.hideAtSharedEdge),
          )
        : null;
      const newSide = mode === null ? null : rawSide;
      const { dimmed } = state;

      if (kind === 'DOCKED_NONE') {
        if (newSide === null) {
          // Still not docked — update workArea silently
          const nextState: EdgeDockState = { kind: 'DOCKED_NONE', workArea: newWorkArea, dimmed };
          return { nextState, effects: [] };
        }
        // Became docked
        const nextState: EdgeDockState = {
          kind: dockedKindFromSide(newSide),
          workArea: newWorkArea,
          dimmed,
          ...(mode === 'fade' ? { mode } : {}),
        };
        return {
          nextState,
          effects: [broadcast(newSide, false, dimmed)],
        };
      }

      if (kind === 'DOCKED_LEFT' || kind === 'DOCKED_RIGHT') {
        const currentSide = sideFromKind(kind);

        if (newSide === null) {
          // Dragged off edge
          const nextState: EdgeDockState = { kind: 'DOCKED_NONE', workArea: newWorkArea, dimmed };
          return {
            nextState,
            effects: [broadcast(null, false, dimmed)],
          };
        }

        if (newSide === currentSide) {
          // Same side — update workArea / hide mode silently
          const nextState: EdgeDockState = {
            kind,
            workArea: newWorkArea,
            dimmed,
            ...(mode === 'fade' ? { mode } : {}),
          };
          return { nextState, effects: [] };
        }

        // Direct switch to opposite edge
        const nextState: EdgeDockState = {
          kind: dockedKindFromSide(newSide),
          workArea: newWorkArea,
          dimmed,
          ...(mode === 'fade' ? { mode } : {}),
        };
        return {
          nextState,
          effects: [broadcast(newSide, false, dimmed)],
        };
      }

      return { nextState: state, effects: [] };
    }

    // -----------------------------------------------------------------------
    case 'DISPLAY_CHANGED': {
      const { workArea, offscreen } = event;

      const effects: EdgeDockEffect[] = [{ type: 'ANIM_CANCEL' }];

      // If faded out at a shared seam, restore opacity + mouse interactivity immediately.
      if (
        (state.kind === 'HIDING' || state.kind === 'REVEALING' || state.kind === 'HIDDEN_LEFT' || state.kind === 'HIDDEN_RIGHT') &&
        modeOf(state) === 'fade'
      ) {
        const side = state.kind === 'HIDING' || state.kind === 'REVEALING'
          ? state.side : sideFromKind(state.kind);
        effects.push({ type: 'FADE_REVEAL', side, ms: 0 });
      }

      if (state.dimmed) {
        effects.push({ type: 'CLEAR_DIM' });
      }

      effects.push(broadcast(null, false, false));

      if (offscreen) {
        effects.push({ type: 'SNAP_TO_CENTER', workArea, windowWidth: cfg.windowWidth });
      }

      const nextState: EdgeDockState = {
        kind: 'DOCKED_NONE',
        workArea,
        dimmed: false,
      };

      return { nextState, effects };
    }

    // -----------------------------------------------------------------------
    default:
      return assertNever(event);
  }
}

function assertNever(x: never): never {
  throw new Error(`Unhandled event: ${JSON.stringify(x)}`);
}
