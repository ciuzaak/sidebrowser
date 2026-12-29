import { describe, it, expect } from 'vitest';
import {
  computeNewWindowBounds,
  recoverWindowBounds,
  sanitizeWorkspace,
} from '../../src/main/workspace-persistence';

describe('workspace-persistence', () => {
  const primary = { x: 0, y: 0, width: 1920, height: 1080 };
  const secondary = { x: 1920, y: 0, width: 1920, height: 1080 };

  it('sanitizes valid multi-window workspaces and drops corrupt entries', () => {
    const ws = sanitizeWorkspace({
      windows: [
        {
          bounds: { x: 10.4, y: 20.6, width: 393, height: 852 },
          tabs: {
            tabs: [{ id: 't1', url: 'https://example.com', isMobile: true }],
            activeId: 't1',
          },
        },
        { bounds: { x: 0, y: 0, width: 10, height: 10 }, tabs: { tabs: [], activeId: '' } },
        null,
        {
          bounds: { x: 1920, y: 40, width: 412, height: 915 },
          tabs: {
            tabs: [{ id: 't2', url: 'https://github.com', isMobile: false }],
            activeId: 't2',
          },
        },
      ],
    });
    expect(ws).not.toBeNull();
    expect(ws!.windows).toHaveLength(2);
    expect(ws!.windows[0]!.bounds).toEqual({ x: 10, y: 21, width: 393, height: 852 });
    expect(ws!.windows[1]!.tabs.activeId).toBe('t2');
  });

  it('returns null when no valid window remains', () => {
    expect(sanitizeWorkspace(null)).toBeNull();
    expect(sanitizeWorkspace({ windows: [] })).toBeNull();
    expect(
      sanitizeWorkspace({
        windows: [{ bounds: { x: Number.NaN, y: 0, width: 393, height: 852 }, tabs: { tabs: [{ id: 'a', url: 'https://a.com', isMobile: true }], activeId: 'a' } }],
      }),
    ).toBeNull();
  });

  it('recovers offscreen window bounds onto primary display center', () => {
    const onSecondary = { x: 2000, y: 100, width: 393, height: 852 };
    expect(
      recoverWindowBounds(onSecondary, [{ workArea: primary }, { workArea: secondary }], primary),
    ).toEqual(onSecondary);

    // Secondary unplugged -> snap to primary center.
    expect(recoverWindowBounds(onSecondary, [{ workArea: primary }], primary)).toEqual({
      x: 764,
      y: 114,
      width: 393,
      height: 852,
    });
  });

  it('cascades new window bounds from anchor and flips direction near the right edge', () => {
    expect(computeNewWindowBounds(null, 393, 852, primary)).toEqual({
      x: 764,
      y: 114,
      width: 393,
      height: 852,
    });

    const leftDocked = { x: 0, y: 40, width: 393, height: 852 };
    expect(computeNewWindowBounds(leftDocked, 393, 852, primary)).toEqual({
      x: 36,
      y: 64,
      width: 393,
      height: 852,
    });

    const rightDocked = { x: 1527, y: 40, width: 393, height: 852 };
    expect(computeNewWindowBounds(rightDocked, 393, 852, primary)).toEqual({
      x: 1491,
      y: 64,
      width: 393,
      height: 852,
    });
  });
});
