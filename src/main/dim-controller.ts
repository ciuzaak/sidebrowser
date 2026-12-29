/**
 * DimController: idempotent, race-safe apply/clear/retarget state machine for
 * CSS dim effects. CssTarget interface decouples from Electron so unit tests
 * can use vi.fn() mocks. Production code passes WebContents directly.
 */

import type { DimSettings } from './settings';
import { buildFilterCSS } from './build-filter-css';

export interface CssTarget {
  insertCSS(rule: string): Promise<string>;
  removeInsertedCSS(key: string): Promise<void>;
}

export class DimController {
  // Track the requested target even while the previous CSS is being removed.
  // Object identity lets clear/retarget invalidate either pending operation.
  private state: { target: CssTarget; rule: string; key: string | null } | null = null;

  async apply(target: CssTarget, dim: DimSettings): Promise<void> {
    const rule = buildFilterCSS(dim.effect, dim);
    if (rule === null) {
      await this.clear();
      return;
    }
    const prev = this.state;
    if (prev?.target === target && prev.rule === rule) return;
    const next = { target, rule, key: null as string | null };
    this.state = next;
    if (prev?.key != null) {
      await safeRemove(prev.target, prev.key);
      if (this.state !== next) return;
    }

    let key: string;
    try {
      key = await target.insertCSS(rule);
    } catch {
      // Target may have been destroyed while awaiting insertCSS.
      if (this.state === next) this.state = null;
      return;
    }

    // If clear() or a newer apply()/restyle() ran while insertCSS was in flight,
    // immediately clean up the stale CSS instead of sticking the page dimmed.
    if (this.state !== next) {
      await safeRemove(target, key);
      return;
    }
    next.key = key;
  }

  async clear(): Promise<void> {
    const prev = this.state;
    this.state = null;
    if (prev?.key != null) await safeRemove(prev.target, prev.key);
  }

  async retarget(newTarget: CssTarget, dim: DimSettings): Promise<void> {
    // No-op when inactive: avoids pre-applying dim before cursor leaves window
    if (!this.state) return;
    await this.apply(newTarget, dim);
  }

  async restyle(dim: DimSettings): Promise<void> {
    if (this.state) await this.apply(this.state.target, dim);
  }

  get isActive(): boolean {
    return this.state !== null;
  }
}

async function safeRemove(target: CssTarget, key: string): Promise<void> {
  try {
    await target.removeInsertedCSS(key);
  } catch {
    // Target WebContents may already be destroyed or navigated away.
  }
}
