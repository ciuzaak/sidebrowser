import { AppWindow, X, Plus, TriangleAlert, Volume2, VolumeX, type LucideIcon } from 'lucide-react';
import { useEffect, useRef, type ReactElement, type RefObject } from 'react';
import { useTabsStore } from '../store/tab-store';
import { tabLabel } from '../lib/chrome-labels';
import { Favicon } from './Favicon';

interface TabDrawerProps {
  open: boolean;
  onSelect: () => void;
  /** M13: fired when the user mousedowns outside the drawer + outside the toggle. */
  onOutsideClose: () => void;
  /** M13: ref to the topbar toggle so we don't auto-close when the user clicks it. */
  toggleRef: RefObject<HTMLButtonElement | null>;
}

export function TabDrawer({ open, onSelect, onOutsideClose, toggleRef }: TabDrawerProps): ReactElement | null {
  const tabs = useTabsStore((s) => s.tabs);
  const order = useTabsStore((s) => s.tabOrder);
  const activeId = useTabsStore((s) => s.activeId);
  const drawerRef = useRef<HTMLDivElement | null>(null);

  // M13: close on outside-click, plus keyboard Esc/Enter dismissal for Ctrl+Tab cycling.
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent): void => {
      const target = e.target as Node | null;
      if (target === null) return;
      if (drawerRef.current?.contains(target)) return;
      if (toggleRef.current?.contains(target)) return;
      onOutsideClose();
    };
    const onKey = (e: KeyboardEvent): void => {
      const target = e.target as HTMLElement | null;
      const inOtherInput =
        target !== null &&
        !drawerRef.current?.contains(target) &&
        target.closest('input, textarea, select') !== null;
      if (e.key === 'Escape') {
        if (inOtherInput) return;
        e.preventDefault();
        onOutsideClose();
      } else if (e.key === 'Enter') {
        // Only dismiss on bare Enter (e.g. confirming a Ctrl+Tab cycle) when
        // focus is not on an interactive button or input control.
        if (target?.closest('button, input, textarea, select, a, [role="button"]')) return;
        e.preventDefault();
        onOutsideClose();
      }
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open, onOutsideClose, toggleRef]);

  if (!open) return null;

  const createTab = async (): Promise<void> => {
    await window.sidebrowser.createTab();
    onSelect();
  };

  const createWindow = async (): Promise<void> => {
    await window.sidebrowser.newWindow();
    onSelect();
  };

  const activate = async (id: string): Promise<void> => {
    if (id !== activeId) await window.sidebrowser.activateTab(id);
    onSelect();
  };

  const toggleMute = (e: React.MouseEvent, id: string, muted: boolean): void => {
    e.stopPropagation();
    void window.sidebrowser.setMuted(id, !muted);
  };

  const close = async (e: React.MouseEvent, id: string): Promise<void> => {
    e.stopPropagation();
    await window.sidebrowser.closeTab(id);
    // If the last tab was closed, main auto-creates a blank; snapshot will update.
  };

  return (
    <div
      ref={drawerRef}
      data-testid="tab-drawer"
      className="flex max-h-[60vh] flex-col overflow-y-auto border-b border-[var(--border)] bg-[var(--surface)] shadow-[var(--shadow-elevated)]"
    >
      <div className="flex border-b border-[var(--border-subtle)]">
        <DrawerButton
          icon={Plus}
          label="New tab"
          testId="tab-drawer-new"
          onClick={createTab}
          className="flex-1 border-b-0"
        />
        <DrawerButton
          icon={AppWindow}
          label="New window"
          testId="tab-drawer-new-window"
          onClick={createWindow}
          className="shrink-0 border-b-0 border-l border-[var(--border-subtle)]"
        />
      </div>
      {order.map((id) => {
        const tab = tabs[id];
        if (!tab) return null;
        const label = tabLabel(tab);
        const isActive = id === activeId;
        return (
          <button
            key={id}
            type="button"
            data-testid="tab-drawer-item"
            data-tab-id={id}
            data-active={isActive ? 'true' : 'false'}
            onClick={() => void activate(id)}
            className={
              'flex w-full items-center gap-2 px-3 py-2 text-left text-sm ' +
              'border-b border-[var(--border-subtle)] transition-colors duration-100 ' +
              'hover:bg-[var(--accent-tint)] ' +
              (isActive
                ? 'bg-[var(--active-row-bg)] text-[var(--active-row-fg)] shadow-[inset_2px_0_0_var(--accent)] '
                : 'text-[var(--fg)] ')
            }
          >
            {/* M16: unloaded tabs (lazy restore / auto-unload) are dimmed. */}
            <span className={`contents ${tab.loaded ? '' : '[&>*]:opacity-55'}`}>
              <Favicon src={tab.favicon} size={14} />
              <span className="flex-1 truncate" data-loaded={tab.loaded ? 'true' : 'false'}>
                {label}
              </span>
            </span>
            {tab.crashed !== null && (
              <TriangleAlert size={14} className="shrink-0 text-[var(--danger)]" aria-label="Page crashed" />
            )}
            {(tab.audible || tab.muted) && (
              <span
                role="button"
                aria-label={tab.muted ? 'Unmute tab' : 'Mute tab'}
                data-testid="tab-drawer-audio"
                onClick={(e) => toggleMute(e, id, tab.muted)}
                className="rounded-[var(--radius-sm)] p-1 text-[var(--fg-muted)] hover:bg-[var(--accent-tint)] hover:text-[var(--fg)]"
              >
                {tab.muted ? <VolumeX size={14} /> : <Volume2 size={14} />}
              </span>
            )}
            <span
              role="button"
              aria-label="Close tab"
              data-testid="tab-drawer-close"
              onClick={(e) => void close(e, id)}
              className="rounded-[var(--radius-sm)] p-1 text-[var(--fg-faint)] hover:bg-[var(--accent-tint)] hover:text-[var(--fg)]"
            >
              <X size={14} />
            </span>
          </button>
        );
      })}
    </div>
  );
}

function DrawerButton({
  icon: Icon,
  label,
  testId,
  onClick,
  className = '',
}: {
  icon: LucideIcon;
  label: string;
  testId: string;
  onClick: () => void;
  className?: string;
}): ReactElement {
  return (
    <button
      type="button"
      data-testid={testId}
      onClick={onClick}
      className={`flex items-center gap-2 border-b border-[var(--border-subtle)] px-3 py-2 text-left text-sm font-medium text-[var(--accent-text)] hover:bg-[var(--accent-tint)] ${className}`}
    >
      <Icon size={14} />
      <span>{label}</span>
    </button>
  );
}
