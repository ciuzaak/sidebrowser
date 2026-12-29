import { test, expect, _electron as electron, type ElectronApplication, type Page } from '@playwright/test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { getChromeWindow, waitForAddressBarReady } from './helpers';

async function chromeWindows(app: ElectronApplication, count: number): Promise<Page[]> {
  let pages: Page[] = [];
  await expect.poll(async () => {
    pages = app.windows().filter((p) => p.url().endsWith('/index.html'));
    return pages.length;
  }, { timeout: 10_000 }).toBe(count);
  await Promise.all(pages.map(waitForAddressBarReady));
  return pages;
}

const snapshot = (page: Page) => page.evaluate(() => window.sidebrowser.requestTabsSnapshot());

test('windows isolate tab commands, share settings and restore only open windows', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sidebrowser-windows-'));
  const launch = () => electron.launch({
    args: [resolve('out/main/index.cjs'), `--user-data-dir=${dir}`],
    env: { ...process.env, SIDEBROWSER_E2E: '1' },
  });
  let app: ElectronApplication | undefined;
  try {
    app = await launch();
    const first = await getChromeWindow(app);
    await waitForAddressBarReady(first);
    await first.getByTestId('topbar-tabs-toggle').click();
    await first.getByTestId('tab-drawer-new-window').click();
    const second = (await chromeWindows(app, 2)).find((p) => p !== first)!;
    const firstId = (await snapshot(first)).activeId!;
    const secondId = (await snapshot(second)).activeId!;
    expect(secondId).not.toBe(firstId);
    const extra = await second.evaluate(() => window.sidebrowser.createTab());
    await first.evaluate((id) => window.sidebrowser.closeTab(id), extra.id);
    expect((await snapshot(first)).tabs.map((t) => t.id)).toEqual([firstId]);
    expect((await snapshot(second)).tabs.map((t) => t.id)).toEqual([secondId, extra.id]);
    await first.evaluate(() => window.sidebrowser.updateSettings({ browsing: { defaultIsMobile: false } }));
    expect((await second.evaluate(() => window.sidebrowser.getSettings())).browsing.defaultIsMobile).toBe(false);
    await app.close();

    app = await launch();
    const restored = await chromeWindows(app, 2);
    const ids = await Promise.all(restored.map(async (p) => (await snapshot(p)).activeId));
    expect([...ids].sort()).toEqual([firstId, extra.id].sort());
    const primary = restored[ids.indexOf(firstId)];
    await primary.evaluate(() => window.sidebrowser.closeWindow());
    const [remaining] = await chromeWindows(app, 1);
    expect((await snapshot(remaining)).activeId).toBe(extra.id);
    await app.close();

    app = await launch();
    const [last] = await chromeWindows(app, 1);
    expect((await snapshot(last)).tabs.map((t) => t.id)).toEqual([secondId, extra.id]);
  } finally {
    await app?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
