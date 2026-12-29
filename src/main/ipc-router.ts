import {
  ipcMain,
  nativeTheme,
  type BrowserWindow,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
  type WebContents,
  type WebFrameMain,
} from 'electron';
import { IpcChannels, type IpcContract } from '@shared/ipc-contract';
import type { ViewManager } from './view-manager';
import type { SettingsStore } from './settings-store';
import type { HistoryStore } from './history-store';
import { rankSuggestions, recentEntries, SUGGEST_LIMIT, topSites } from './suggestion-ranker';
import type { DownloadsManager } from './downloads';
import { getPersistentSession } from './session-manager';
import { clearAllSiteData, clearCaches, measureStorage } from './storage';

/** Per-window services resolved from the IPC sender's chrome WebContents. */
export interface ManagedWindowTarget {
  readonly window: BrowserWindow;
  readonly viewManager: ViewManager;
  readonly openPdf: () => Promise<void>;
  readonly endCycle: () => void;
}

/** App-level multi-window host injected into registerIpcRouter. */
export interface WindowRouterHost {
  /**
   * Returns the window target iff `sender` is a registered chrome window's
   * main frame. Untrusted page frames and destroyed windows return null.
   */
  resolveChromeSender(
    sender: WebContents,
    senderFrame: WebFrameMain | null,
  ): ManagedWindowTarget | null;
  /** Open a new sidebrowser window in the same process. */
  createWindow(url?: string): void;
  /** All currently live windows. */
  allWindows(): Iterable<ManagedWindowTarget>;
  /** Broadcast an app-wide event to every live chrome window. */
  broadcastToAll(channel: string, payload: unknown): void;
}

/**
 * Wires up all ipcMain handlers once for the whole multi-window application.
 *
 * Security & multi-window routing: every `ipcMain.handle` and `ipcMain.on`
 * resolves `event.sender` + `event.senderFrame` via `host.resolveChromeSender`
 * so page WebContentsViews can never invoke chrome IPC and each chrome window
 * operates exclusively on its own ViewManager / BrowserWindow.
 */
export function registerIpcRouter(
  host: WindowRouterHost,
  settingsStore: SettingsStore,
  historyStore: HistoryStore,
  downloads: DownloadsManager,
): () => void {
  const resolve = (
    event: IpcMainInvokeEvent | IpcMainEvent,
  ): ManagedWindowTarget | null => host.resolveChromeSender(event.sender, event.senderFrame);

  const handle = <C extends keyof IpcContract>(
    channel: C,
    fn: (target: ManagedWindowTarget, payload: IpcContract[C]['request']) => unknown,
  ): void => {
    ipcMain.removeHandler(channel);
    ipcMain.handle(channel, (event, payload: IpcContract[C]['request']) => {
      const target = resolve(event);
      if (!target) return undefined;
      return fn(target, payload);
    });
  };

  const listeners: Array<[string, (e: IpcMainEvent, ...args: unknown[]) => void]> = [];
  const on = <C extends keyof IpcContract>(
    channel: C,
    fn: (target: ManagedWindowTarget, payload: IpcContract[C]['request']) => void,
  ): void => {
    const wrapped = (event: IpcMainEvent, payload: IpcContract[C]['request']): void => {
      const target = resolve(event);
      if (!target) return;
      fn(target, payload);
    };
    ipcMain.on(channel, wrapped);
    listeners.push([channel, wrapped as (e: IpcMainEvent, ...args: unknown[]) => void]);
  };

  // PDF picker.
  handle(IpcChannels.pdfOpen, (target) => target.openPdf());

  // Multi-window creation.
  handle(IpcChannels.windowNew, (_target, payload) => {
    host.createWindow(payload?.url);
  });

  // Tab management.
  handle(IpcChannels.tabCreate, (target, payload) =>
    target.viewManager.createTab(
      payload?.url,
      payload?.activate !== undefined ? { activate: payload.activate } : {},
    ),
  );
  handle(IpcChannels.tabClose, (target, payload) => {
    target.viewManager.closeTab(payload.id);
  });
  handle(IpcChannels.tabActivate, (target, payload) => {
    target.viewManager.activateTab(payload.id);
  });
  handle(IpcChannels.tabsRequestSnapshot, (target) => target.viewManager.snapshot());

  // Per-tab navigation.
  handle(IpcChannels.tabNavigate, (target, payload) => {
    target.viewManager.navigate(payload.id, payload.url);
  });
  handle(IpcChannels.tabGoBack, (target, payload) => {
    target.viewManager.goBack(payload.id);
  });
  handle(IpcChannels.tabGoForward, (target, payload) => {
    target.viewManager.goForward(payload.id);
  });
  handle(IpcChannels.tabReload, (target, payload) => {
    target.viewManager.reload(payload.id);
  });
  handle(IpcChannels.tabSetMobile, (target, payload) => {
    target.viewManager.setMobile(payload.id, payload.isMobile);
  });
  handle(IpcChannels.tabStop, (target, payload) => {
    target.viewManager.stop(payload.id);
  });
  handle(IpcChannels.tabSetMuted, (target, payload) => {
    target.viewManager.setMuted(payload.id, payload.muted);
  });

  // M17: Spotlight backdrop snapshot + chrome layout + self-drawn window controls.
  handle(IpcChannels.viewCaptureActive, (target) => target.viewManager.captureActiveForBackdrop());
  on(IpcChannels.viewSetTopInset, (target, payload) => {
    target.viewManager.setTopInset(payload.px);
  });
  on(IpcChannels.chromeSetHeight, (target, payload) => {
    target.viewManager.setChromeHeight(payload.heightPx);
  });
  on(IpcChannels.viewSetSuppressed, (target, payload) => {
    target.viewManager.setSuppressed(payload.suppressed);
  });
  on(IpcChannels.windowMinimize, (target) => {
    if (!target.window.isDestroyed()) target.window.minimize();
  });
  on(IpcChannels.windowClose, (target) => {
    if (!target.window.isDestroyed()) target.window.close();
  });
  on(IpcChannels.cycleEnd, (target) => {
    target.endCycle();
  });

  // M16: find in page (active tab of the requesting window).
  handle(IpcChannels.findStart, (target, payload) => {
    const wc = target.viewManager.getActiveWebContents();
    if (!wc || payload.text === '') return;
    wc.findInPage(payload.text, { forward: payload.forward, findNext: payload.newSession });
  });
  on(IpcChannels.findStop, (target) => {
    target.viewManager.getActiveWebContents()?.stopFindInPage('clearSelection');
  });

  // M16: downloads (app-wide shared session).
  handle(IpcChannels.downloadsList, () => downloads.list());
  on(IpcChannels.downloadsOpen, (target, payload) => downloads.open(payload.id, target.window.webContents.id));
  on(IpcChannels.downloadsShowInFolder, (_target, payload) => downloads.showInFolder(payload.id));
  on(IpcChannels.downloadsCancel, (_target, payload) => downloads.cancel(payload.id));
  on(IpcChannels.downloadsClear, () => downloads.clear());

  // M16: Settings → Storage.
  handle(IpcChannels.storageUsage, () =>
    measureStorage(getPersistentSession().getStoragePath() ?? ''),
  );
  handle(IpcChannels.storageClearCache, () => clearCaches(getPersistentSession()));
  handle(IpcChannels.storageClearSiteData, async () => {
    await clearAllSiteData(getPersistentSession());
    // Live pages in every open window would otherwise keep cleared session state.
    for (const target of host.allWindows()) {
      target.viewManager.reloadAllLoaded();
    }
  });

  // Settings RPCs.
  handle(IpcChannels.settingsGet, () => settingsStore.get());
  handle(IpcChannels.settingsUpdate, (_target, payload) => settingsStore.update(payload));

  // Native theme query.
  handle(IpcChannels.nativeThemeGet, () => ({
    shouldUseDarkColors: nativeTheme.shouldUseDarkColors,
  }));

  // History RPCs (shared across all windows).
  handle(IpcChannels.historyRecent, (_target, payload) => historyStore.recent(payload.limit));
  handle(IpcChannels.historySuggest, (_target, payload) => {
    const q = payload.query.trim();
    if (q === '') {
      return recentEntries(historyStore.all(), SUGGEST_LIMIT).map((e) => ({
        url: e.url,
        title: e.title,
        favicon: e.favicon,
        tier: 0 as const,
      }));
    }
    return rankSuggestions(historyStore.all(), q, Date.now());
  });
  handle(IpcChannels.historyTopSites, (_target, payload) =>
    topSites(historyStore.all(), payload.limit, Date.now()),
  );
  on(IpcChannels.historyRemove, (_target, payload) => {
    historyStore.remove(payload.url);
  });
  on(IpcChannels.historyClear, () => {
    historyStore.clearAll();
  });

  // Broadcast history changes to every live chrome window.
  const offHistoryChanged = historyStore.onChanged(() => {
    host.broadcastToAll(IpcChannels.historyChanged, {});
  });

  return () => {
    offHistoryChanged();
    for (const [ch, fn] of listeners) {
      ipcMain.removeListener(ch, fn);
    }
  };
}
