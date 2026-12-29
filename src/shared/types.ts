// Shared types used by main, preload, and renderer.

/** Active web view state, mirrored between main (source of truth) and renderer (Zustand). */
export interface Tab {
  /** nanoid; stable across this tab's lifetime (create → close). */
  id: string;
  url: string;
  title: string;
  /** Detected built-in PDF viewer, including PDF responses without a .pdf URL. */
  isPdf?: boolean;
  /** True = mobile UA + viewport behaviour; false = desktop. Per-tab independent (spec §2). */
  isMobile: boolean;
  /** Favicon URL (http(s) or data:) populated by `page-favicon-updated`. null = none received yet. */
  favicon: string | null;
  isLoading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  /**
   * M16: false = no live page yet (lazy-restored at launch) or unloaded by the
   * inactive-tab timer. Activating the tab loads / restores it.
   */
  loaded: boolean;
  /** M16: the page is currently playing audio. */
  audible: boolean;
  /** M16: user mute (TabDrawer speaker button). Auto-mute is applied separately. */
  muted: boolean;
  /** M16: renderer gone / hung; null when healthy. */
  crashed: TabCrashState;
}

export type TabCrashState = 'crashed' | 'unresponsive' | null;

/**
 * Full tabs snapshot broadcast on create/close/activate events.
 * Individual field changes (url/title/loading) go via tab:updated to avoid
 * re-serialising the whole list on every page title ping.
 */
export interface TabsSnapshot {
  tabs: Tab[];
  /** null only if the list is empty mid-transition — renderer ensures at least one active tab. */
  activeId: string | null;
}

/** Main → renderer broadcast of EdgeDock state (§5.1). Drives TopBar fade on hidden. */
export interface WindowState {
  docked: 'left' | 'right' | null;
  hidden: boolean;
  dimmed: boolean;
}

/** Factory for a freshly-created tab. Main owns the nanoid and the URL; everything else defaults. */
export function makeEmptyTab(id: string, url: string, isMobile: boolean = true): Tab {
  return {
    id,
    url,
    title: '',
    isMobile,
    favicon: null,
    isLoading: false,
    canGoBack: false,
    canGoForward: false,
    loaded: true,
    audible: false,
    muted: false,
    crashed: null,
  };
}

// ── Settings (spec §7) ───────────────────────────────────────────────────────
// Type-only definitions live here so main, preload, and renderer can all import
// them via `@shared/types`. `DEFAULTS` and any runtime constants stay in
// `src/main/settings.ts` (which re-exports these for back-compat).

export interface WindowSettings {
  width: number;            // 393
  height: number;           // 852
  preset: 'iphone14pro' | 'iphonese' | 'pixel7';
  edgeThresholdPx: number;  // 8, 0–50
  alwaysOnTop: boolean;     // M14: default true. Edge-dock force-overrides this
                            // while the window is docked/hiding so the trigger
                            // strip stays reachable regardless of user choice.
}

export interface MouseLeaveSettings {
  delayMs: number;          // 100, 0–2000
}

export interface DimSettings {
  effect: 'dark' | 'light' | 'blur' | 'none';
  blurPx: number;           // 0–40
  darkBrightness: number;   // 0–1 (filter brightness multiplier)
  /**
   * M13: white-overlay opacity in [0, 1]. Was previously a `filter:
   * brightness()` multiplier in [1, 3]; renamed semantically but the field
   * key is kept to avoid a settings-file migration. clampSettings snaps
   * values >1 down to 1 on first save post-upgrade.
   */
  lightBrightness: number;
  transitionMs: number;     // 0–1000
}

export interface EdgeDockSettings {
  enabled: boolean;         // true
  animationMs: number;      // 200, 0 = instant
  triggerStripPx: number;   // 3, 1–10
  /** Hide by fading in place when docked at a shared dual-monitor seam. */
  hideAtSharedEdge: boolean; // true
  /** Hover dwell ms before revealing at a shared monitor seam (prevents cross-screen misfires). */
  sharedEdgeDwellMs: number; // 200, 0–1000
}

export type SecondInstanceAction = 'focus' | 'new-window';

export interface LifecycleSettings {
  restoreTabsOnLaunch: boolean;
  /** M16: unload tabs inactive this long (minutes); 0 = never. One of DISCARD_AFTER_OPTIONS. */
  discardAfterMin: number;
  /** What launching a second sidebrowser instance should do. */
  secondInstanceAction: SecondInstanceAction;
}

export interface BrowsingSettings {
  defaultIsMobile: boolean;
  /** Mobile UA (Android Chrome by default) — sourced from `MOBILE_UA` in @shared/settings-defaults at DEFAULTS construction. */
  mobileUserAgent: string;
  /** M16: mute every tab while the window is hidden at the screen edge. */
  muteWhenHidden: boolean;
}

export type ThemeChoice = 'system' | 'dark' | 'light';
export type PdfToolbarTheme = ThemeChoice | 'custom';

export interface AppearanceSettings {
  theme: ThemeChoice;
  pdfToolbarTheme: PdfToolbarTheme;
  pdfToolbarColor: string;
}

/**
 * 一个搜索引擎条目。Builtins 用稳定字符串 id（'google'/'duckduckgo'/'bing'/'baidu'），
 * 自定义条目由 renderer 在 + 时用 nanoid 生成 id。`urlTemplate` 必须含 `{query}` 占位符
 * 才能通过 main 侧 `clampSearch` 校验。`builtin` 字段以 main 侧的 `BUILTIN_SEARCH_ENGINE_IDS`
 * 为权威——外部传入的 builtin 标记会被 clamp 修正。
 */
export interface SearchEngine {
  id: string;
  name: string;
  urlTemplate: string;
  builtin: boolean;
}

/**
 * Search section（spec §3.1）。`engines` 数组前 N 个永远是 builtins（按
 * `BUILTIN_SEARCH_ENGINES` 表的顺序），自定义追加在后。`activeId` 必须存在
 * 于 `engines` 的 id 集合中，否则 main 侧 fallback 到 'google'。
 */
export interface SearchSettings {
  engines: SearchEngine[];
  activeId: string;
}

export interface Settings {
  window: WindowSettings;
  mouseLeave: MouseLeaveSettings;
  dim: DimSettings;
  edgeDock: EdgeDockSettings;
  lifecycle: LifecycleSettings;
  browsing: BrowsingSettings;
  appearance: AppearanceSettings;
  search: SearchSettings;
}

/**
 * One-level-deep partial: each top-level section is optional, and *within* a
 * section every field is optional too. Used as the wire type for
 * `settings:update` (IPC contract) and as the input shape of `clampSettings`
 * + `SettingsStore.update`. Lives in `@shared/types` because both the
 * shared IPC contract and the main process consume it — the shared layer
 * mustn't import from `src/main/`.
 */
export type SettingsPatch = {
  window?: Partial<WindowSettings>;
  mouseLeave?: Partial<MouseLeaveSettings>;
  dim?: Partial<DimSettings>;
  edgeDock?: Partial<EdgeDockSettings>;
  lifecycle?: Partial<LifecycleSettings>;
  browsing?: Partial<BrowsingSettings>;
  appearance?: Partial<AppearanceSettings>;
  search?: Partial<SearchSettings>;
};

/**
 * 单条浏览历史。URL 是去重主键 — 重访同一 URL 只更新 lastVisitedAt + visitCount。
 * Title / favicon 由 page-title-updated / page-favicon-updated 事件后填，
 * 非空才覆盖（避免页面切换瞬间被空值清空）。
 */
export interface HistoryEntry {
  /** 去重主键。从 did-navigate 拿到的 canonicalized URL（host 已 lowercased）。 */
  url: string;
  /** 页面标题。空字符串 = 还没收到 page-title-updated 事件。 */
  title: string;
  /** Favicon URL（http(s) 或 data:）。null = 没收到事件或页面无 favicon。 */
  favicon: string | null;
  /** 首次访问的 epoch ms。LRU 计数不参考此字段。 */
  firstVisitedAt: number;
  /** 最近一次访问的 epoch ms。LRU 用此字段，autocomplete 排序也用。 */
  lastVisitedAt: number;
  /** 访问次数。≥ 1。每次 did-navigate（非 SPA 内导航）+1。 */
  visitCount: number;
}

/**
 * 自动补全单项。HistoryEntry 的子集（剥掉 firstVisitedAt 与 visitCount，前端不直接用）。
 * `tier` 用于调试 / 测试（v1 UI 不染色）。
 */
export interface Suggestion {
  url: string;
  title: string;
  favicon: string | null;
  /** 0 = URL 前缀；1 = URL substring；2 = title substring。 */
  tier: 0 | 1 | 2;
}

/**
 * NewTab "Frequent" tile (M17): one per host (leading `www.` ignored, so
 * http/https/www variants merge), ranked by summed frecency.
 */
export interface TopSite {
  /** Highest-scoring origin within the host group — the tile navigates here. */
  origin: string;
  /** Host with a leading `www.` stripped — tile label. */
  host: string;
  favicon: string | null;
}

/** One download in the M16 Downloads drawer (session lifetime). */
export interface DownloadInfo {
  id: string;
  filename: string;
  /** Absolute path the file is (being) saved to. */
  path: string;
  url: string;
  /** 'blocked' = refused at start because the file type is dangerous (M16). */
  state: 'progressing' | 'completed' | 'cancelled' | 'interrupted' | 'blocked';
  receivedBytes: number;
  /** 0 when the server sent no Content-Length. */
  totalBytes: number;
  startedAt: number;
  /** Tab webContents that started it (null for e.g. a popup). */
  webContentsId: number | null;
  /** Executable / script type: never opened from the drawer, only shown in its folder. */
  executable: boolean;
}

/** Find-in-page result for the active tab (M16). */
export interface FindResult {
  activeMatchOrdinal: number;
  matches: number;
}

/** Settings → Storage usage breakdown in bytes (M16). */
export interface StorageUsage {
  httpCache: number;
  codeCache: number;
  serviceWorker: number;
  other: number;
  total: number;
}

