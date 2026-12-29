import {
  app,
  BrowserWindow,
  screen,
  nativeTheme,
  session,
  shell,
  clipboard,
  dialog,
  type Rectangle,
  type WebContents,
  type WebFrameMain,
} from 'electron';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { ViewManager } from './view-manager';
import { registerIpcRouter, type ManagedWindowTarget } from './ipc-router';
import {
  createTabStore,
  loadPersistedTabs,
  type PersistedTabs,
} from './tab-persistence';
import {
  computeNewWindowBounds,
  recoverWindowBounds,
  sanitizeWorkspace,
  type PersistedWindowState,
  type PersistedWorkspace,
} from './workspace-persistence';
import { CursorWatcher } from './cursor-watcher';
import { DimController } from './dim-controller';
import { EdgeDock } from './edge-dock';
import { SettingsStore, createElectronBackend } from './settings-store';
import {
  WindowBoundsPersister,
  type Rect,
  type WindowBoundsBackend,
} from './window-bounds';
import { IpcChannels } from '@shared/ipc-contract';
import type { HistoryEntry, Settings, SettingsPatch } from '@shared/types';
import { HistoryStore, createElectronHistoryBackend } from './history-store';
import { HistoryRecorder } from './history-recorder';
import { installApplicationMenu } from './keyboard-shortcuts';
import { TabCycler } from './tab-cycler';
import { isSafeExternalUrl } from './safe-external';
import { buildContextMenuTemplate as buildContextMenuTemplateForTest } from './context-menu';
import { handleSecondInstance } from './single-instance';
import { installMobileHeaderRewriter } from './mobile-emulation';
import { getPersistentSession } from './session-manager';
import { installPermissionPolicy } from './permissions';
import { DownloadsManager } from './downloads';
import { PdfFiles } from './pdf-files';
import { isCursorInside } from './cursor-state';
import { PdfToolbarThemes } from './pdf-toolbar-theme';
import { resolvePdfToolbarStyle } from '@shared/pdf-toolbar';

const APP_TITLE = 'sidebrowser';
const DISCARD_CHECK_MS = 60_000;
const WORKSPACE_SAVE_DEBOUNCE_MS = 1000;
const WORKSPACE_SAVE_MAX_WAIT_MS = 5000;

const CHROME_CSP = [
  "default-src 'self' file:",
  "script-src 'self' file:",
  "style-src 'self' file: 'unsafe-inline'",
  "img-src 'self' file: data: https: http:",
  "font-src 'self' file: data:",
  "connect-src 'self'",
].join('; ');

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
  // app.quit() is async; exit immediately so the rest of app setup doesn't run.
  process.exit(0);
}

/**
 * E2E quiet mode: under Playwright (SIDEBROWSER_E2E=1) windows are shown
 * inactive (no focus steal), fully transparent, click-through and off the
 * taskbar, so test runs don't disturb the developer's desktop.
 * Set SIDEBROWSER_E2E_VISIBLE=1 to watch a run.
 */
const E2E_QUIET =
  process.env['SIDEBROWSER_E2E'] === '1' && process.env['SIDEBROWSER_E2E_VISIBLE'] !== '1';
if (E2E_QUIET) {
  app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
}

function createPdfFiles(
  window: BrowserWindow,
  views: ViewManager,
  onDialogStateChange: (open: boolean) => void = () => {},
): PdfFiles {
  const withDialog = async <T>(run: () => Promise<T>): Promise<T> => {
    onDialogStateChange(true);
    try { return await run(); }
    finally { onDialogStateChange(false); }
  };
  return new PdfFiles({
    pickFile: async () => {
      if (window.isDestroyed()) return null;
      const result = await withDialog(() => dialog.showOpenDialog(window, {
        title: 'Open PDF',
        filters: [{ name: 'PDF documents', extensions: ['pdf'] }],
        properties: ['openFile'],
      }));
      return result.canceled ? null : result.filePaths[0] ?? null;
    },
    openTab: (url) => {
      if (!window.isDestroyed()) views.createTab(url, { isMobile: false });
    },
    showError: async (message) => {
      if (!window.isDestroyed()) {
        try {
          await withDialog(() => dialog.showMessageBox(window, {
            type: 'error', title: 'Open PDF', message, buttons: ['OK'],
          }));
        } catch (err) {
          console.error('[sidebrowser] PDF error dialog failed:', err);
        }
      }
    },
  });
}

function createBrowserWindow(
  initialBounds: Rectangle,
  initialAlwaysOnTop: boolean,
): BrowserWindow {
  const win = new BrowserWindow({
    x: initialBounds.x,
    y: initialBounds.y,
    width: initialBounds.width,
    height: initialBounds.height,
    title: APP_TITLE,
    alwaysOnTop: initialAlwaysOnTop,
    titleBarStyle: 'hidden',
    maximizable: false,
    show: !E2E_QUIET,
    webPreferences: {
      preload: join(__dirname, '../preload/index.cjs'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  if (initialAlwaysOnTop) {
    win.setAlwaysOnTop(true, 'screen-saver', 1);
  }
  win.setAutoHideMenuBar(true);

  if (E2E_QUIET) {
    win.setOpacity(0);
    win.setIgnoreMouseEvents(true);
    win.setSkipTaskbar(true);
    win.once('ready-to-show', () => {
      if (!win.isDestroyed()) win.showInactive();
    });
  }

  if (process.env['ELECTRON_RENDERER_URL']) {
    void win.loadURL(process.env['ELECTRON_RENDERER_URL']);
  } else {
    void win.loadFile(join(__dirname, '../renderer/index.html'));
  }

  return win;
}

function applyEffectiveAlwaysOnTop(
  win: BrowserWindow,
  userSetting: boolean,
  edgeDockActive: boolean,
): void {
  if (win.isDestroyed()) return;
  const effective = userSetting || edgeDockActive;
  win.setAlwaysOnTop(effective, 'screen-saver', 1);
  if (effective) {
    win.moveTop();
  }
}

function seedTabs(
  viewManager: ViewManager,
  persisted: PersistedTabs | null,
  initialUrl?: string,
): void {
  if (persisted) {
    for (const pt of persisted.tabs) {
      viewManager.createTab(pt.url, {
        id: pt.id,
        isMobile: pt.isMobile,
        title: pt.title,
        favicon: pt.favicon,
        history: pt.history,
        activate: false,
        load: false,
      });
    }
    viewManager.activateTab(persisted.activeId);
  } else {
    viewManager.createTab(initialUrl ?? 'about:blank');
  }
}

interface ElectronBoundsStoreInstance {
  get(key: 'bounds'): Rect | undefined;
  set(key: 'bounds', value: Rect): void;
}

function createBoundsBackend(): WindowBoundsBackend {
  const requireCjs = createRequire(import.meta.url);
  const StoreModule = requireCjs('electron-store') as
    | { default: new (opts?: unknown) => ElectronBoundsStoreInstance }
    | (new (opts?: unknown) => ElectronBoundsStoreInstance);
  const StoreCtor =
    typeof StoreModule === 'function' ? StoreModule : StoreModule.default;
  const store = new StoreCtor({
    name: 'window-bounds',
    defaults: {},
  }) as ElectronBoundsStoreInstance;
  return {
    get: () => store.get('bounds'),
    set: (v) => { store.set('bounds', v); },
  };
}

interface WindowSession extends ManagedWindowTarget {
  readonly wcId: number;
  snapshotTabs(): PersistedTabs | null;
  readonly watcher: CursorWatcher;
  readonly dim: DimController;
  readonly edgeDock: EdgeDock;
  readonly cycler: TabCycler;
  readonly pdfFiles: PdfFiles;
  isPdfDialogOpen(): boolean;
  isEdgeDockActive(): boolean;
  emitWindowMoved(): void;
  onDisplayChanged(): void;
  applySettingsChange(
    settings: Settings,
    flags: {
      presetChanged: boolean;
      alwaysOnTopChanged: boolean;
      edgeDockConfigChanged: boolean;
      mobileUaChanged: boolean;
    },
  ): void;
  triggerCycleForTest(direction: 1 | -1): void;
  endCycleForTest(): void;
}

app.whenReady().then(() => {
  // Production CSP for the chrome renderer (defaultSession is chrome-only;
  // web tabs run in persist:sidebrowser). Skipped in Vite dev mode where HMR
  // injects inline preamble scripts.
  if (!process.env['ELECTRON_RENDERER_URL']) {
    session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
      if (details.url.startsWith('file://') && details.url.endsWith('/index.html')) {
        callback({
          responseHeaders: {
            ...details.responseHeaders,
            'Content-Security-Policy': [CHROME_CSP],
          },
        });
        return;
      }
      callback({});
    });
  }

  // 1. App-global stores & services.
  const settingsStore = new SettingsStore(createElectronBackend(), { writeDebounceMs: 300 });
  // Windows can temporarily report an empty monitor list even though the
  // primary display still has a usable work area (e.g. on an inactive desktop).
  const getDisplays = (): Electron.Display[] => {
    const displays = screen.getAllDisplays();
    return displays.length ? displays : [screen.getPrimaryDisplay()];
  };
  const boundsPersister = new WindowBoundsPersister(
    createBoundsBackend(),
    { getAllDisplays: getDisplays, getPrimaryDisplay: () => screen.getPrimaryDisplay() },
    (cb, ms) => setTimeout(cb, ms),
    (h) => { clearTimeout(h); },
  );
  const historyStore = new HistoryStore(createElectronHistoryBackend());
  const tabStore = createTabStore();

  // Multi-window registry keyed by chrome BrowserWindow webContents.id.
  const sessions = new Map<number, WindowSession>();
  let lastFocusedWcId: number | null = null;
  let isQuitting = false;

  const getFocusedSession = (): WindowSession | null => {
    const focusedWin = BrowserWindow.getFocusedWindow();
    if (focusedWin && !focusedWin.isDestroyed()) {
      const s = sessions.get(focusedWin.webContents.id);
      if (s) return s;
    }
    if (lastFocusedWcId !== null) {
      const s = sessions.get(lastFocusedWcId);
      if (s && !s.window.isDestroyed()) return s;
    }
    for (const s of sessions.values()) {
      if (!s.window.isDestroyed()) return s;
    }
    return null;
  };

  const broadcastToAll = (channel: string, payload: unknown): void => {
    for (const s of sessions.values()) {
      if (!s.window.isDestroyed()) s.window.webContents.send(channel, payload);
    }
  };

  // Coalesced multi-window workspace saver (writes both `workspace` and legacy `tabs` + primary bounds).
  let workspaceTimer: ReturnType<typeof setTimeout> | null = null;
  let workspaceFirstPendingAt: number | null = null;

  const serializeWorkspace = (): PersistedWorkspace | null => {
    const windows: PersistedWindowState[] = [];
    for (const s of sessions.values()) {
      if (s.window.isDestroyed()) continue;
      const tabs = s.snapshotTabs();
      if (!tabs) continue;
      windows.push({
        bounds: s.edgeDock.getVisibleBounds(),
        tabs,
      });
    }
    return windows.length > 0 ? { windows } : null;
  };

  const commitWorkspace = (): void => {
    if (workspaceTimer !== null) {
      clearTimeout(workspaceTimer);
      workspaceTimer = null;
    }
    workspaceFirstPendingAt = null;
    try {
      const ws = serializeWorkspace();
      if (!ws) return;
      // Write the workspace and its legacy mirror in one file update.
      tabStore.set({ workspace: ws, tabs: ws.windows[0]!.tabs });
      boundsPersister.markDirty(ws.windows[0]!.bounds);
    } catch (err) {
      console.error('[sidebrowser] workspace persist failed:', err);
    }
  };

  const scheduleWorkspaceSave = (): void => {
    if (isQuitting) return;
    const now = Date.now();
    workspaceFirstPendingAt ??= now;
    if (workspaceTimer !== null) clearTimeout(workspaceTimer);
    const wait = Math.max(
      0,
      Math.min(WORKSPACE_SAVE_DEBOUNCE_MS, workspaceFirstPendingAt + WORKSPACE_SAVE_MAX_WAIT_MS - now),
    );
    workspaceTimer = setTimeout(() => commitWorkspace(), wait);
  };

  // 2. Shared persistent session policies & services.
  installPermissionPolicy(getPersistentSession());
  installMobileHeaderRewriter(getPersistentSession(), (wcId) => {
    for (const s of sessions.values()) {
      const state = s.viewManager.getMobileEmulationState(wcId);
      if (state) return state;
    }
    return null;
  });

  const pdfToolbarThemes = new PdfToolbarThemes(() =>
    resolvePdfToolbarStyle(settingsStore.get().appearance, nativeTheme.shouldUseDarkColors),
  );

  const downloads: DownloadsManager = new DownloadsManager({
    getDirectory: () => process.env['SIDEBROWSER_E2E_DOWNLOADS_DIR'] ?? app.getPath('downloads'),
    onChanged: () => broadcastToAll(IpcChannels.downloadsChanged, downloads.list()),
    onStarted: (sourceId) => {
      const owner = sourceId == null ? null : Array.from(sessions.values()).find(
        (s) => s.viewManager.getTabIdForWebContents(sourceId) !== null,
      );
      const target = owner ?? getFocusedSession();
      if (target && !target.window.isDestroyed()) {
        target.window.webContents.send(IpcChannels.downloadsStarted, {});
      }
    },
    openPath: (p) => shell.openPath(p),
    openPdf: async (p, chromeId) => {
      await sessions.get(chromeId)?.pdfFiles.openPath(p);
    },
    showItemInFolder: (p) => { shell.showItemInFolder(p); },
  });
  downloads.install(getPersistentSession());

  const buildSearchUrlForSelection = (text: string): string => {
    const s = settingsStore.get().search;
    const tpl =
      s.engines.find((e) => e.id === s.activeId)?.urlTemplate ??
      'https://www.google.com/search?q={query}';
    return tpl.replace('{query}', encodeURIComponent(text));
  };
  const openExternalSafe = (url: string): void => {
    if (isSafeExternalUrl(url)) void shell.openExternal(url);
  };

  // 3. Per-window factory (single-process multi-window core).
  const openWindow = (opts?: {
    bounds?: Rect;
    persistedTabs?: PersistedTabs | null;
    initialUrl?: string;
  }): WindowSession => {
    const currentSettings = settingsStore.get();
    let initialBounds: Rect;
    if (opts?.bounds) {
      initialBounds = recoverWindowBounds(
        opts.bounds,
        getDisplays(),
        screen.getPrimaryDisplay().workArea,
      );
    } else if (sessions.size === 0) {
      initialBounds = boundsPersister.loadOrDefault(
        currentSettings.window.width,
        currentSettings.window.height,
      );
    } else {
      const anchor = getFocusedSession()?.edgeDock.getVisibleBounds() ?? null;
      const wa = anchor
        ? (() => {
            try { return screen.getDisplayMatching(anchor).workArea; }
            catch { return screen.getPrimaryDisplay().workArea; }
          })()
        : screen.getPrimaryDisplay().workArea;
      initialBounds = computeNewWindowBounds(
        anchor,
        currentSettings.window.width,
        currentSettings.window.height,
        wa,
      );
    }

    const win = createBrowserWindow(initialBounds, currentSettings.window.alwaysOnTop);
    const wcId = win.webContents.id;
    let edgeDockActive = false;
    let pdfDialogCount = 0;

    win.on('focus', () => {
      lastFocusedWcId = wcId;
      applyEffectiveAlwaysOnTop(win, settingsStore.get().window.alwaysOnTop, edgeDockActive);
    });

    const viewManager = new ViewManager(
      win,
      () => {
        const s = settingsStore.get();
        return {
          defaultIsMobile: s.browsing.defaultIsMobile,
          mobileUserAgent: s.browsing.mobileUserAgent,
          muteWhenHidden: s.browsing.muteWhenHidden,
        };
      },
      new HistoryRecorder(historyStore),
    );

    // Reset TabDrawer top inset on chrome reload/crash.
    win.webContents.on('did-start-loading', () => viewManager.setTopInset(0));

    // Per-window tab broadcasts & workspace persistence triggers.
    viewManager.onTabUpdated((tab) => {
      if (!win.isDestroyed()) win.webContents.send(IpcChannels.tabUpdated, tab);
      scheduleWorkspaceSave();
    });
    viewManager.onSnapshot((snapshot) => {
      if (!win.isDestroyed()) win.webContents.send(IpcChannels.tabsSnapshot, snapshot);
      scheduleWorkspaceSave();
    });

    viewManager.onTabAttach((wc) => pdfToolbarThemes.attach(wc));

    let onPdfDialogStateChange = (open: boolean): void => { pdfDialogCount += open ? 1 : -1; };
    const pdfFiles = createPdfFiles(win, viewManager, (open) => onPdfDialogStateChange(open));

    viewManager.setContextMenuDeps({
      openInSystemBrowser: openExternalSafe,
      openInNewTab: (url) => { viewManager.createTab(url); },
      copyToClipboard: (text) => { clipboard.writeText(text); },
      searchSelection: (text) => { viewManager.createTab(buildSearchUrlForSelection(text)); },
      viewSource: (url) => { viewManager.createTab(`view-source:${url}`); },
      navigateActive: (a) => {
        if (a === 'back') viewManager.goBackActive();
        else if (a === 'forward') viewManager.goForwardActive();
        else viewManager.reloadActive();
      },
      get activeSearchEngineName(): string {
        const s = settingsStore.get().search;
        return s.engines.find((e) => e.id === s.activeId)?.name ?? 'Google';
      },
    });

    // Per-window Ctrl+Tab cycler.
    const refocusChrome = (): void => {
      if (!win.isDestroyed()) win.webContents.focus();
    };
    const cycler = new TabCycler({
      activateNext: () => { viewManager.activateRelativeTab(+1); refocusChrome(); },
      activatePrev: () => { viewManager.activateRelativeTab(-1); refocusChrome(); },
      broadcastCycleState: (active) => {
        if (!win.isDestroyed()) win.webContents.send(IpcChannels.cycleState, { active });
      },
    });
    cycler.attach(win.webContents);
    viewManager.onTabAttach((wc) => {
      cycler.attach(wc);
      wc.on('focus', () => {
        if (!win.isDestroyed()) win.webContents.send(IpcChannels.tabFocused, {});
      });
      wc.on('found-in-page', (_e, result) => {
        if (win.isDestroyed() || wc !== viewManager.getActiveWebContents()) return;
        win.webContents.send(IpcChannels.findResult, {
          activeMatchOrdinal: result.activeMatchOrdinal,
          matches: result.matches,
        });
      });
    });
    win.on('blur', () => cycler.end());

    // Per-window idle tab discard timer.
    const discardTimer = setInterval(() => {
      void viewManager.discardInactive(
        Date.now(),
        settingsStore.get().lifecycle.discardAfterMin,
        downloads.busyWebContentsIds(),
      );
    }, DISCARD_CHECK_MS);

    // A save triggered by another window can race this renderer's first load.
    // Keep the original tabs in the workspace until seeding completes.
    let pendingTabs = opts?.persistedTabs ?? null;
    win.webContents.once('did-finish-load', () => {
      seedTabs(viewManager, pendingTabs, opts?.initialUrl);
      pendingTabs = null;
    });

    // Per-window Dim + EdgeDock + CursorWatcher (supports dual-monitor shared-edge fade).
    const dim = new DimController();
    const getWorkArea = (): Rectangle => {
      const b = win.getBounds();
      try { return screen.getDisplayMatching(b).workArea; }
      catch { return screen.getPrimaryDisplay().workArea; }
    };

    const edgeDock = new EdgeDock({
      setWindowX: (x) => {
        if (win.isDestroyed()) return;
        const b = win.getBounds();
        win.setBounds({ ...b, x: Math.round(x) });
      },
      setWindowPosition: (x, y) => {
        if (win.isDestroyed()) return;
        win.setBounds({ ...win.getBounds(), x: Math.round(x), y: Math.round(y) });
      },
      setWindowOpacity: (opacity) => {
        if (E2E_QUIET || win.isDestroyed()) return;
        win.setOpacity(opacity);
      },
      setWindowIgnoreMouseEvents: (ignore) => {
        if (E2E_QUIET || win.isDestroyed()) return;
        win.setIgnoreMouseEvents(ignore);
      },
      getWindowBounds: () => win.getBounds(),
      applyDim: () => {
        const wc = viewManager.getActiveWebContents();
        if (wc) void dim.apply(wc, settingsStore.get().dim);
        if (!win.isDestroyed()) win.setTitle('');
      },
      clearDim: () => {
        void dim.clear();
        if (!win.isDestroyed()) win.setTitle(APP_TITLE);
      },
      broadcastState: (s) => {
        if (!win.isDestroyed()) {
          if (sessions.size === 1 || sessions.keys().next().value === wcId) {
            boundsPersister.markDirty(edgeDock.getVisibleBounds());
          }
          scheduleWorkspaceSave();
        }
        const nextActive = s.docked !== null || s.hidden;
        if (nextActive !== edgeDockActive) {
          edgeDockActive = nextActive;
          applyEffectiveAlwaysOnTop(win, settingsStore.get().window.alwaysOnTop, edgeDockActive);
        }
        viewManager.setWindowHidden(s.hidden);
        if (!win.isDestroyed()) win.webContents.send(IpcChannels.windowState, s);
      },
      now: () => Date.now(),
      setInterval: (cb, ms) => setInterval(cb, ms),
      clearInterval: (h) => { clearInterval(h); },
      config: () => {
        const s = settingsStore.get();
        return {
          edgeThresholdPx: s.window.edgeThresholdPx,
          animationMs: s.edgeDock.animationMs,
          triggerStripPx: s.edgeDock.triggerStripPx,
          windowWidth: win.isDestroyed() ? s.window.width : win.getBounds().width,
          enabled: s.edgeDock.enabled,
          hideAtSharedEdge: s.edgeDock.hideAtSharedEdge,
        };
      },
    });

    const emitWindowMoved = (): void => {
      if (win.isDestroyed()) return;
      edgeDock.dispatch({
        type: 'WINDOW_MOVED',
        bounds: win.getBounds(),
        workArea: getWorkArea(),
        displayBounds: getDisplays().map((d) => d.bounds),
      });
    };

    const watcher = new CursorWatcher({
      getCursorPoint: () => screen.getCursorScreenPoint(),
      getWindowBounds: () => (win.isDestroyed() ? null : edgeDock.getHitBounds()),
      getEnterDelayMs: () =>
        edgeDock.isFadeHidden() ? settingsStore.get().edgeDock.sharedEdgeDwellMs : 0,
      settings: settingsStore.get().mouseLeave,
    });

    onPdfDialogStateChange = (open): void => {
      pdfDialogCount += open ? 1 : -1;
      if (win.isDestroyed()) return;
      if (open) edgeDock.dispatch({ type: 'MOUSE_ENTER' });
      else if (pdfDialogCount === 0 && process.env['SIDEBROWSER_E2E'] !== '1') {
        const inside = isCursorInside(screen.getCursorScreenPoint(), win.getBounds());
        edgeDock.dispatch({ type: inside ? 'MOUSE_ENTER' : 'MOUSE_LEAVE' });
      }
    };
    watcher.onLeave(() => {
      if (pdfDialogCount === 0) edgeDock.dispatch({ type: 'MOUSE_LEAVE' });
    });
    watcher.onEnter(() => edgeDock.dispatch({ type: 'MOUSE_ENTER' }));

    const syncDim = (): void => {
      if (!edgeDock.getState().dimmed) return;
      const wc = viewManager.getActiveWebContents();
      if (wc) void dim.apply(wc, settingsStore.get().dim);
      else void dim.clear();
    };
    viewManager.onSnapshot(syncDim);

    const onMoveOrResize = (): void => {
      emitWindowMoved();
      if (sessions.size === 1 || sessions.keys().next().value === wcId) {
        boundsPersister.markDirty(edgeDock.getVisibleBounds());
      }
      scheduleWorkspaceSave();
    };
    win.on('moved', onMoveOrResize);
    win.on('resize', onMoveOrResize);

    win.once('ready-to-show', () => {
      if (!win.isDestroyed()) {
        win.webContents.send(IpcChannels.appReady, { settings: settingsStore.get() });
      }
      emitWindowMoved();
    });

    const onDisplayChanged = (): void => {
      if (win.isDestroyed()) return;
      const b = win.getBounds();
      const center = { x: b.x + b.width / 2, y: b.y + b.height / 2 };
      const nearest = screen.getDisplayNearestPoint(center);
      const insideAny = getDisplays().some((d) =>
        center.x >= d.workArea.x && center.x < d.workArea.x + d.workArea.width
        && center.y >= d.workArea.y && center.y < d.workArea.y + d.workArea.height,
      );
      const kind = edgeDock.getState().kind;
      const needsReveal = kind === 'HIDING' || kind === 'REVEALING' ||
        kind === 'HIDDEN_LEFT' || kind === 'HIDDEN_RIGHT';
      edgeDock.dispatch({
        type: 'DISPLAY_CHANGED',
        bounds: b,
        workArea: nearest.workArea,
        offscreen: !insideAny || needsReveal,
      });
      emitWindowMoved();
      if (sessions.size === 1 || sessions.keys().next().value === wcId) {
        boundsPersister.markDirty(edgeDock.getVisibleBounds());
      }
      scheduleWorkspaceSave();
    };
    screen.on('display-metrics-changed', onDisplayChanged);
    screen.on('display-removed', onDisplayChanged);
    screen.on('display-added', onDisplayChanged);

    if (process.env['SIDEBROWSER_E2E'] !== '1') {
      watcher.start();
    }

    // Snapshot while live when the last window is about to close so the saved
    // workspace doesn't get cleared to empty.
    win.on('close', () => {
      if (!isQuitting && sessions.size === 1) {
        commitWorkspace();
        boundsPersister.flush();
      }
    });

    win.once('closed', () => {
      clearInterval(discardTimer);
      watcher.stop();
      edgeDock.dispose();
      viewManager.destroy();
      screen.removeListener('display-metrics-changed', onDisplayChanged);
      screen.removeListener('display-removed', onDisplayChanged);
      screen.removeListener('display-added', onDisplayChanged);
      sessions.delete(wcId);
      if (lastFocusedWcId === wcId) lastFocusedWcId = null;
      // If other windows remain open (user closed one window, not quitting the
      // whole app), drop the closed window from persisted workspace.
      if (!isQuitting && sessions.size > 0) {
        commitWorkspace();
      }
    });

    const managedSession: WindowSession = {
      wcId,
      snapshotTabs: () => pendingTabs ?? viewManager.serializeForPersistence(),
      window: win,
      viewManager,
      watcher,
      dim,
      edgeDock,
      cycler,
      pdfFiles,
      openPdf: () => pdfFiles.pickAndOpen(),
      endCycle: () => cycler.end(),
      isPdfDialogOpen: () => pdfDialogCount > 0,
      isEdgeDockActive: () => edgeDockActive,
      emitWindowMoved,
      onDisplayChanged,
      applySettingsChange: (settings, flags) => {
        if (win.isDestroyed()) return;
        viewManager.refreshAudio();
        if (flags.mobileUaChanged) viewManager.refreshMobileUserAgent();
        syncDim();
        watcher.setDelayMs(settings.mouseLeave.delayMs);
        if (flags.presetChanged) {
          const b = win.getBounds();
          if (b.width !== settings.window.width || b.height !== settings.window.height) {
            const state = edgeDock.getState();
            const anchorRight = state.kind === 'DOCKED_RIGHT' ||
              (state.kind !== 'DOCKED_NONE' && state.mode === 'fade' &&
                (state.kind === 'HIDDEN_RIGHT' || ('side' in state && state.side === 'right')));
            const { width, height } = settings.window;
            win.setBounds({ x: anchorRight ? b.x + b.width - width : b.x, y: b.y, width, height });
          }
        }
        if (flags.edgeDockConfigChanged) {
          edgeDock.dispatch({ type: 'CONFIG_CHANGED' });
          emitWindowMoved();
          if (sessions.size === 1 || sessions.keys().next().value === wcId) {
            boundsPersister.markDirty(edgeDock.getVisibleBounds());
          }
        }
        if (flags.alwaysOnTopChanged || flags.edgeDockConfigChanged) {
          applyEffectiveAlwaysOnTop(win, settings.window.alwaysOnTop, edgeDockActive);
        }
        win.webContents.send(IpcChannels.settingsChanged, settings);
      },
      triggerCycleForTest: (direction) => {
        viewManager.activateRelativeTab(direction);
        if (!win.isDestroyed()) win.webContents.send(IpcChannels.cycleState, { active: true });
      },
      endCycleForTest: () => {
        if (!win.isDestroyed()) win.webContents.send(IpcChannels.cycleState, { active: false });
      },
    };

    sessions.set(wcId, managedSession);
    lastFocusedWcId = wcId;
    return managedSession;
  };

  // 4. Register single multi-window IPC router (with strict chrome-sender validation).
  const disposeIpcRouter = registerIpcRouter(
    {
      resolveChromeSender: (sender: WebContents, senderFrame: WebFrameMain | null) => {
        const s = sessions.get(sender.id);
        if (!s || s.window.isDestroyed()) return null;
        if (sender !== s.window.webContents || senderFrame !== s.window.webContents.mainFrame) {
          return null;
        }
        return s;
      },
      createWindow: (url?: string) => {
        openWindow({ initialUrl: url });
      },
      allWindows: () => sessions.values(),
      broadcastToAll,
    },
    settingsStore,
    historyStore,
    downloads,
  );

  // 5. Global Application Menu — routes shortcuts dynamically to the focused window.
  installApplicationMenu({
    onOpenPdf: () => { void getFocusedSession()?.pdfFiles.pickAndOpen(); },
    onNewWindow: () => { openWindow(); },
    onNewTab: () => { getFocusedSession()?.viewManager.createTab('about:blank'); },
    onCloseActiveTab: () => { getFocusedSession()?.viewManager.closeActiveTab(); },
    onReloadActive: () => { getFocusedSession()?.viewManager.reloadActive(); },
    onHardReloadActive: () => { getFocusedSession()?.viewManager.reloadHardActive(); },
    onGoBack: () => { getFocusedSession()?.viewManager.goBackActive(); },
    onGoForward: () => { getFocusedSession()?.viewManager.goForwardActive(); },
    onToggleDevTools: () => { getFocusedSession()?.viewManager.toggleDevToolsActive(); },
    onResetZoom: () => { getFocusedSession()?.viewManager.resetActiveZoom(); },
    onZoomIn: () => { getFocusedSession()?.viewManager.zoomActive('in'); },
    onZoomOut: () => { getFocusedSession()?.viewManager.zoomActive('out'); },
    onReopenClosedTab: () => { getFocusedSession()?.viewManager.reopenClosedTab(); },
    emitToRenderer: (action) => {
      const s = getFocusedSession();
      if (s && !s.window.isDestroyed()) {
        s.window.webContents.send(IpcChannels.chromeShortcut, { action });
      }
    },
  });

  // 6. Second-instance handler (focus existing window OR open a new window).
  app.on('second-instance', () => {
    if (settingsStore.get().lifecycle.secondInstanceAction === 'new-window') {
      openWindow();
      return;
    }
    const target = getFocusedSession();
    if (!target) {
      openWindow();
      return;
    }
    handleSecondInstance({
      isDestroyed: () => target.window.isDestroyed(),
      isMinimized: () => target.window.isMinimized(),
      restore: () => target.window.restore(),
      show: () => target.window.show(),
      focus: () => target.window.focus(),
      forceRevealIfHidden: () => target.edgeDock.forceRevealIfHidden(),
    });
  });

  // 7. Native theme fan-out across all windows.
  const onNativeThemeUpdated = (): void => {
    pdfToolbarThemes.refresh();
    broadcastToAll(IpcChannels.nativeThemeUpdated, {
      shouldUseDarkColors: nativeTheme.shouldUseDarkColors,
    });
  };
  nativeTheme.on('updated', onNativeThemeUpdated);

  // 8. Settings live-apply fan-out across all windows.
  let lastSettings = settingsStore.get();
  settingsStore.onChanged((settings) => {
    pdfToolbarThemes.refresh();
    const presetChanged = settings.window.preset !== lastSettings.window.preset;
    const alwaysOnTopChanged = settings.window.alwaysOnTop !== lastSettings.window.alwaysOnTop;
    const edgeDockConfigChanged =
      presetChanged ||
      settings.window.edgeThresholdPx !== lastSettings.window.edgeThresholdPx ||
      settings.edgeDock.triggerStripPx !== lastSettings.edgeDock.triggerStripPx ||
      settings.edgeDock.enabled !== lastSettings.edgeDock.enabled ||
      settings.edgeDock.hideAtSharedEdge !== lastSettings.edgeDock.hideAtSharedEdge;
    const mobileUaChanged = settings.browsing.mobileUserAgent !== lastSettings.browsing.mobileUserAgent;
    lastSettings = settings;

    for (const s of sessions.values()) {
      s.applySettingsChange(settings, {
        presetChanged,
        alwaysOnTopChanged,
        edgeDockConfigChanged,
        mobileUaChanged,
      });
    }
  });

  // 9. Restore previous workspace (multi-window) or legacy single-window session.
  const restoreTabs = settingsStore.get().lifecycle.restoreTabsOnLaunch;
  const savedWorkspace = restoreTabs ? sanitizeWorkspace(tabStore.get('workspace')) : null;
  if (savedWorkspace && savedWorkspace.windows.length > 0) {
    for (const w of savedWorkspace.windows) {
      openWindow({ bounds: w.bounds, persistedTabs: w.tabs });
    }
  } else {
    const legacyTabs = restoreTabs ? loadPersistedTabs(tabStore) : null;
    openWindow({ persistedTabs: legacyTabs });
  }

  // 10. E2E test hooks — preserve full compatibility with single-window specs
  // while exposing multi-window hooks.
  if (process.env['SIDEBROWSER_E2E'] === '1') {
    const primary = (): WindowSession => {
      const s = getFocusedSession();
      if (!s) throw new Error('No open sidebrowser window');
      return s;
    };
    (globalThis as Record<string, unknown>)['__sidebrowserTestHooks'] = {
      fireLeaveNow: () => primary().watcher.emitLeaveNow(),
      fireEnterNow: () => primary().watcher.emitEnterNow(),
      getActiveWebContents: () => primary().viewManager.getActiveWebContents(),
      isPdfDialogOpen: () => primary().isPdfDialogOpen(),
      getWebContentsByUrlSubstring: (s: string) => {
        for (const sess of sessions.values()) {
          const wc = sess.viewManager.getWebContentsByUrlSubstring(s);
          if (wc) return wc;
        }
        return null;
      },
      emitWindowMoved: () => primary().emitWindowMoved(),
      emitDisplayChanged: () => primary().onDisplayChanged(),
      getEdgeDockState: () => primary().edgeDock.getState(),
      getWindowBounds: () => primary().window.getBounds(),
      setWindowBounds: (b: Rectangle) => primary().window.setBounds(b),
      getSettings: (): Settings => settingsStore.get(),
      updateSettings: (p: SettingsPatch): Settings => settingsStore.update(p),
      getActiveViewBounds: () => primary().viewManager.getActiveBoundsForTest(),
      flushWindowBounds: () => {
        commitWorkspace();
        boundsPersister.flush();
      },
      requestWindowClose: () => primary().window.close(),
      getIsWindowVisible: () => !primary().window.isDestroyed() && primary().window.isVisible(),
      getActiveZoomFactor: (): number => {
        const vm = primary().viewManager;
        const id = vm.getActiveId();
        return id === null ? 1.0 : vm.getZoom(id);
      },
      emitZoomChange: (dir: 'in' | 'out'): void => {
        const wc = primary().viewManager.getActiveWebContents();
        if (wc) wc.emit('zoom-changed', null, dir);
      },
      triggerResetZoom: (): void => { primary().viewManager.resetActiveZoom(); },
      seedHistory: (entries: HistoryEntry[]): void => historyStore.seed(entries),
      getHistoryAll: (): HistoryEntry[] => historyStore.all(),
      triggerCycle: (direction: 1 | -1): void => primary().triggerCycleForTest(direction),
      endCycle: (): void => primary().endCycleForTest(),
      getWindowTitle: (): string => (primary().window.isDestroyed() ? '' : primary().window.getTitle()),
      simulateContextMenu: (
        wc: WebContents,
        params: { linkURL?: string; selectionText?: string },
      ): string[] => {
        const tpl = buildContextMenuTemplateForTest(
          { linkURL: params.linkURL ?? '', selectionText: params.selectionText ?? '' } as Electron.ContextMenuParams,
          {
            openInSystemBrowser: () => {},
            openInNewTab: () => {},
            copyToClipboard: () => {},
            searchSelection: () => {},
            viewSource: () => {},
            navigateActive: () => {},
            canGoBack: true,
            canGoForward: true,
            edit: () => {},
            replaceMisspelling: () => {},
            addToDictionary: () => {},
            copyImageAt: () => {},
            saveUrl: () => {},
            zoom: () => {},
            zoomPercent: 100,
            activeSearchEngineName: settingsStore.get().search.engines.find((e) =>
              e.id === settingsStore.get().search.activeId,
            )?.name ?? 'Google',
          },
          wc.getURL(),
        );
        return tpl.map((i) => i.label ?? (i.type === 'separator' ? '---' : ''));
      },
      getActiveViewVisible: (): boolean | null => primary().viewManager.getActiveViewVisibleForTest(),
      getIsMinimized: (): boolean => !primary().window.isDestroyed() && primary().window.isMinimized(),
      crashActive: (): void => { primary().viewManager.getActiveWebContents()?.forcefullyCrashRenderer(); },
      unloadTab: (id: string): boolean => primary().viewManager.unloadTab(id),
      discardNow: (minutes: number): Promise<string[]> =>
        primary().viewManager.discardInactive(
          Date.now() + minutes * 60_000 + 1,
          minutes,
          downloads.busyWebContentsIds(),
        ),
      reopenClosedTab: (): boolean => primary().viewManager.reopenClosedTab(),
      zoomActive: (action: 'in' | 'out' | 'reset'): void => { primary().viewManager.zoomActive(action); },
      setWindowHidden: (hidden: boolean): void => { primary().viewManager.setWindowHidden(hidden); },
      isActiveAudioMuted: (): boolean => primary().viewManager.getActiveWebContents()?.isAudioMuted() ?? false,
      sendShortcut: (action: string): void => {
        const win = primary().window;
        if (!win.isDestroyed()) win.webContents.send(IpcChannels.chromeShortcut, { action });
      },
      getWindowCount: (): number => sessions.size,
      openNewWindow: (url?: string): void => { openWindow({ initialUrl: url }); },
    };
  }

  app.on('activate', () => {
    if (sessions.size === 0) openWindow();
  });

  // 11. Before-quit: flush all pending state and clean up app-wide resources.
  app.on('before-quit', () => {
    isQuitting = true;
    commitWorkspace();
    settingsStore.flush();
    boundsPersister.flush();
    historyStore.flush();
    downloads.dispose();
    pdfToolbarThemes.dispose();
    nativeTheme.off('updated', onNativeThemeUpdated);
    disposeIpcRouter();
  });
}).catch((err: unknown) => {
  console.error('[sidebrowser] bootstrap failed:', err);
  app.quit();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
