/**
 * Pure multi-window workspace persistence & placement helpers.
 * No Electron imports — fully unit-testable in plain Node.
 */

import { sanitizePersisted, type PersistedTabs } from './tab-persistence';
import type { Rect } from './window-bounds';

export interface PersistedWindowState {
  bounds: Rect;
  tabs: PersistedTabs;
}

export interface PersistedWorkspace {
  windows: PersistedWindowState[];
}

const MIN_WINDOW_DIM = 100;
const NEW_WINDOW_OFFSET_X = 36;
const NEW_WINDOW_OFFSET_Y = 24;

function isValidRect(raw: unknown): raw is Rect {
  if (!raw || typeof raw !== 'object') return false;
  const r = raw as Partial<Rect>;
  return (
    typeof r.x === 'number' && Number.isFinite(r.x) &&
    typeof r.y === 'number' && Number.isFinite(r.y) &&
    typeof r.width === 'number' && Number.isFinite(r.width) && r.width >= MIN_WINDOW_DIM &&
    typeof r.height === 'number' && Number.isFinite(r.height) && r.height >= MIN_WINDOW_DIM
  );
}

/**
 * Validate a persisted multi-window workspace blob. Drops corrupt window
 * entries; returns null if no valid window survives.
 */
export function sanitizeWorkspace(raw: unknown): PersistedWorkspace | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as { windows?: unknown };
  if (!Array.isArray(obj.windows)) return null;

  const cleaned: PersistedWindowState[] = [];
  for (const item of obj.windows) {
    if (!item || typeof item !== 'object') continue;
    const w = item as { bounds?: unknown; tabs?: unknown };
    if (!isValidRect(w.bounds)) continue;
    const tabs = sanitizePersisted(w.tabs);
    if (!tabs) continue;
    cleaned.push({
      bounds: {
        x: Math.round(w.bounds.x),
        y: Math.round(w.bounds.y),
        width: Math.round(w.bounds.width),
        height: Math.round(w.bounds.height),
      },
      tabs,
    });
  }
  return cleaned.length > 0 ? { windows: cleaned } : null;
}

/**
 * Keep `bounds` if its center lies inside any display workArea; otherwise
 * center its dimensions on `primaryWorkArea`.
 */
export function recoverWindowBounds(
  bounds: Rect,
  displays: readonly { workArea: Rect }[],
  primaryWorkArea: Rect,
): Rect {
  const cx = bounds.x + bounds.width / 2;
  const cy = bounds.y + bounds.height / 2;
  const inside = displays.some(
    (d) =>
      cx >= d.workArea.x &&
      cx < d.workArea.x + d.workArea.width &&
      cy >= d.workArea.y &&
      cy < d.workArea.y + d.workArea.height,
  );
  if (inside) return bounds;
  return {
    x: primaryWorkArea.x + Math.round((primaryWorkArea.width - bounds.width) / 2),
    y: primaryWorkArea.y + Math.round((primaryWorkArea.height - bounds.height) / 2),
    width: bounds.width,
    height: bounds.height,
  };
}

/**
 * Compute initial bounds for a freshly created secondary window: cascade from
 * `anchor` when available, flipping direction if cascading would spill past
 * the monitor workArea, and clamping inside `workArea`.
 */
export function computeNewWindowBounds(
  anchor: Rect | null,
  defaultWidth: number,
  defaultHeight: number,
  workArea: Rect,
): Rect {
  const width = anchor ? anchor.width : defaultWidth;
  const height = anchor ? anchor.height : defaultHeight;
  if (!anchor) {
    return {
      x: workArea.x + Math.round((workArea.width - width) / 2),
      y: workArea.y + Math.round((workArea.height - height) / 2),
      width,
      height,
    };
  }
  let x = anchor.x + NEW_WINDOW_OFFSET_X;
  if (x + width > workArea.x + workArea.width) {
    x = anchor.x - NEW_WINDOW_OFFSET_X;
  }
  let y = anchor.y + NEW_WINDOW_OFFSET_Y;
  if (y + height > workArea.y + workArea.height) {
    y = anchor.y - NEW_WINDOW_OFFSET_Y;
  }
  const maxX = Math.max(workArea.x, workArea.x + workArea.width - width);
  const maxY = Math.max(workArea.y, workArea.y + workArea.height - height);
  return {
    x: Math.round(Math.min(maxX, Math.max(workArea.x, x))),
    y: Math.round(Math.min(maxY, Math.max(workArea.y, y))),
    width,
    height,
  };
}
