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
  private state: { target: CssTarget; key: string } | null = null;
  /** Monotonic generation counter to cancel stale async insertCSS completions. */
  private generation = 0;

  async apply(target: CssTarget, dim: DimSettings): Promise<void> {
    const rule = buildFilterCSS(dim.effect, dim);
    if (rule === null) {
      await this.clear();
      return;
    }
    // Idempotent: same target already applied — return early
    if (this.state && this.state.target === target) return;

    const gen = ++this.generation;
    // Different target: remove old CSS first (avoid extra microtask when idle).
    if (this.state) {
      await this.removeCurrent();
      if (gen !== this.generation) return;
    }

    let key: string;
    try {
      key = await target.insertCSS(rule);
    } catch {
      // Target may have been destroyed while awaiting insertCSS.
      return;
    }

    // If clear() or a newer apply()/restyle() ran while insertCSS was in flight,
    // immediately clean up the stale CSS instead of sticking the page dimmed.
    if (gen !== this.generation) {
      await safeRemove(target, key);
      return;
    }
    this.state = { target, key };
  }

  async clear(): Promise<void> {
    this.generation += 1;
    await this.removeCurrent();
  }

  async retarget(newTarget: CssTarget, dim: DimSettings): Promise<void> {
    // No-op when inactive: avoids pre-applying dim before cursor leaves window
    if (!this.state) return;
    await this.apply(newTarget, dim);
  }

  /**
   * Force re-insert CSS on the current target with new settings.
   * No-op when inactive. Used when settings change while dim is active —
   * `retarget` goes through `apply` which short-circuits on same-target,
   * so we can't reuse it for same-target live restyling.
   */
  async restyle(dim: DimSettings): Promise<void> {
    if (!this.state) return;
    const target = this.state.target;
    await this.removeCurrent();
    await this.apply(target, dim);
  }

  get isActive(): boolean {
    return this.state !== null;
  }

  private async removeCurrent(): Promise<void> {
    const prev = this.state;
    if (!prev) return;
    // Clear state synchronously before awaiting so destroyed targets can never
    // wedge the controller or trigger duplicate removals.
    this.state = null;
    await safeRemove(prev.target, prev.key);
  }
}

async function safeRemove(target: CssTarget, key: string): Promise<void> {
  try {
    await target.removeInsertedCSS(key);
  } catch {
    // Target WebContents may already be destroyed or navigated away.
  }
}
