import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactElement, type MouseEvent } from 'react';
import { FolderOpen, X } from 'lucide-react';
import type { HistoryEntry, TopSite } from '@shared/types';
import appIconUrl from '@resources/newtab-icon.png';
import { useActiveTab } from '../store/tab-store';
import { Favicon } from './Favicon';

const NEWTAB_RECENT_LIMIT = 12;
const NEWTAB_TOP_SITES_LIMIT = 8;
const CLEAR_CONFIRM_MS = 4000;

function greetingFor(hour: number): string {
  if (hour >= 5 && hour < 12) return 'Good morning';
  if (hour >= 12 && hour < 18) return 'Good afternoon';
  if (hour >= 18 && hour < 23) return 'Good evening';
  return 'Hello';
}

export function NewTab(): ReactElement {
  const tab = useActiveTab();
  const [entries, setEntries] = useState<HistoryEntry[]>([]);
  const [sites, setSites] = useState<TopSite[]>([]);
  const [confirmClear, setConfirmClear] = useState(false);
  const confirmTimerRef = useRef<number | null>(null);
  // Computed once at mount — page is short-lived; we don't redraw on tick.
  const greeting = useMemo(() => greetingFor(new Date().getHours()), []);

  useEffect(() => {
    let cancelled = false;
    const load = (): void => {
      void window.sidebrowser
        .historyRecent(NEWTAB_RECENT_LIMIT)
        .then((es) => { if (!cancelled) setEntries(es); })
        .catch((err: unknown) => { console.error('[sidebrowser] NewTab historyRecent failed', err); });
      void window.sidebrowser
        .historyTopSites(NEWTAB_TOP_SITES_LIMIT)
        .then((ts) => { if (!cancelled) setSites(ts); })
        .catch((err: unknown) => { console.error('[sidebrowser] NewTab historyTopSites failed', err); });
    };
    load();
    const off = window.sidebrowser.onHistoryChanged(load);
    return () => {
      cancelled = true;
      off();
      if (confirmTimerRef.current !== null) window.clearTimeout(confirmTimerRef.current);
    };
  }, []);

  const navigate = (url: string): void => {
    if (!tab) return;
    void window.sidebrowser.navigate(tab.id, url);
  };

  const openFromPointer = (ev: MouseEvent, url: string): void => {
    if (ev.button === 1) {
      ev.preventDefault();
      void window.sidebrowser.createTab(url, { activate: false });
      return;
    }
    if (ev.button !== 0) return;
    ev.preventDefault();
    if (ev.ctrlKey || ev.metaKey) {
      void window.sidebrowser.createTab(url, { activate: false });
    } else {
      navigate(url);
    }
  };

  const openFromKeyboard = (ev: KeyboardEvent, url: string): void => {
    if (ev.target !== ev.currentTarget) return;
    if (ev.key !== 'Enter' && ev.key !== ' ') return;
    ev.preventDefault();
    navigate(url);
  };

  const remove = (e: MouseEvent, url: string): void => {
    e.stopPropagation();
    e.preventDefault();
    window.sidebrowser.historyRemove(url);
    // Optimistic local update — onHistoryChanged broadcast will reconcile shortly.
    setEntries((prev) => prev.filter((entry) => entry.url !== url));
  };

  const clearAll = (): void => {
    if (!confirmClear) {
      setConfirmClear(true);
      confirmTimerRef.current = window.setTimeout(() => setConfirmClear(false), CLEAR_CONFIRM_MS);
      return;
    }
    if (confirmTimerRef.current !== null) {
      window.clearTimeout(confirmTimerRef.current);
      confirmTimerRef.current = null;
    }
    setConfirmClear(false);
    window.sidebrowser.historyClear();
    // Optimistic — main will broadcast history:changed which re-loads anyway.
    setEntries([]);
    setSites([]);
  };

  return (
    <div
      className="absolute inset-0 flex flex-col items-stretch overflow-y-auto bg-[var(--surface)] text-[var(--fg)]"
      data-testid="newtab"
    >
      <div className="flex flex-col items-center px-4 pt-8 pb-4">
        <img
          src={appIconUrl}
          alt=""
          aria-hidden="true"
          className="mb-3 size-10 rounded-[var(--radius-md)] shadow-[var(--shadow-card)]"
        />
        <h1 className="text-base font-semibold tracking-tight">{greeting}</h1>
        <p className="mt-1 text-xs text-[var(--fg-muted)]">
          Pick up where you left off, or search above.
        </p>
        <button
          type="button"
          data-testid="open-pdf"
          title="Open PDF (Ctrl+O)"
          onClick={() => { void window.sidebrowser.openPdf(); }}
          className="mt-4 flex items-center gap-2 rounded-[var(--radius-md)] bg-[var(--surface-elevated)] px-3 py-2 text-xs text-[var(--fg)] shadow-[var(--shadow-card)] hover:bg-[var(--accent-tint)]"
        >
          <FolderOpen size={14} aria-hidden />
          Open PDF
          <span className="text-[var(--fg-muted)]">Ctrl+O</span>
        </button>
      </div>

      {sites.length > 0 && (
        <section className="px-4 pb-2" data-testid="newtab-frequent">
          <div className="py-2 text-xs font-semibold uppercase tracking-wider text-[var(--fg-muted)]">
            Frequent
          </div>
          <ul className="grid grid-cols-4 gap-x-2 gap-y-3">
            {sites.map((site) => (
              <li key={site.origin}>
                <button
                  type="button"
                  data-testid="newtab-topsite"
                  title={site.origin}
                  onMouseDown={(ev) => openFromPointer(ev, `${site.origin}/`)}
                  onKeyDown={(ev) => openFromKeyboard(ev, `${site.origin}/`)}
                  className="group flex w-full flex-col items-center gap-1 rounded-[var(--radius-md)] p-1 hover:bg-[var(--accent-tint)]"
                >
                  <span className="flex size-10 items-center justify-center rounded-[var(--radius-lg)] bg-[var(--surface-elevated)] shadow-[var(--shadow-card)]">
                    <Favicon src={site.favicon} size={20} />
                  </span>
                  <span className="w-full truncate text-center text-[11px] text-[var(--fg-muted)] group-hover:text-[var(--fg)]">
                    {site.host}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}

      <div className="flex items-center justify-between px-4 py-2">
        <span className="text-xs font-semibold uppercase tracking-wider text-[var(--fg-muted)]">
          Recent
        </span>
        {entries.length > 0 && (
          <button
            type="button"
            data-testid="newtab-clear"
            onClick={clearAll}
            className={
              'rounded-[var(--radius-sm)] px-2 py-1 text-xs transition-colors ' +
              (confirmClear
                ? 'bg-[var(--danger)] text-[var(--danger-fg)]'
                : 'text-[var(--fg-muted)] hover:bg-[var(--accent-tint)] hover:text-[var(--fg)]')
            }
          >
            {confirmClear ? 'Confirm clear' : 'Clear'}
          </button>
        )}
      </div>

      {entries.length === 0 ? (
        <div
          className="px-4 py-6 text-center text-sm text-[var(--fg-muted)]"
          data-testid="newtab-empty"
        >
          No recent pages yet.
        </div>
      ) : (
        <ul className="flex flex-col px-2 pb-6" data-testid="newtab-list">
          {entries.map((e) => (
            <li
              key={e.url}
              tabIndex={0}
              className="group flex cursor-pointer items-center gap-2.5 rounded-[var(--radius-md)] p-2 hover:bg-[var(--accent-tint)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--accent)]"
              onMouseDown={(ev) => openFromPointer(ev, e.url)}
              onKeyDown={(ev) => openFromKeyboard(ev, e.url)}
              data-testid="newtab-item"
            >
              <Favicon src={e.favicon} />
              <div className="min-w-0 flex-1">
                <div className="truncate text-sm">{e.title || e.url}</div>
                <div className="truncate text-xs text-[var(--fg-muted)]">{e.url}</div>
              </div>
              <button
                type="button"
                aria-label="Remove from history"
                onMouseDown={(ev) => ev.stopPropagation()}
                onClick={(ev) => remove(ev, e.url)}
                className="rounded-[var(--radius-sm)] p-1 text-[var(--fg-faint)] opacity-0 hover:bg-[var(--accent-tint)] hover:text-[var(--fg)] focus-visible:opacity-100 group-hover:opacity-100"
                data-testid="newtab-remove"
              >
                <X size={14} />
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
