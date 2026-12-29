import { useEffect } from 'react';
import { create } from 'zustand';
import type { ThemeChoice } from '@shared/types';

export function resolveTheme(choice: ThemeChoice, systemIsDark: boolean): 'dark' | 'light' {
  if (choice === 'dark') return 'dark';
  if (choice === 'light') return 'light';
  return systemIsDark ? 'dark' : 'light';
}

/**
 * Shared native-theme store: ensures a single IPC invoke + listener across
 * App (`useTheme`) and any transient consumer (`FindBar`).
 */
interface NativeThemeState {
  systemIsDark: boolean | null;
  setSystemIsDark: (v: boolean) => void;
}

const useNativeThemeStore = create<NativeThemeState>((set) => ({
  systemIsDark: null,
  setSystemIsDark: (v) => set({ systemIsDark: v }),
}));

let subscribers = 0;
let unsubIpc: (() => void) | null = null;
let initialized = false;

/**
 * Subscribe to the native theme without changing the app's resolved theme.
 * PDF controls may follow the system independently of the app theme.
 */
export function useSystemDark(): boolean | null {
  const systemIsDark = useNativeThemeStore((s) => s.systemIsDark);

  useEffect(() => {
    subscribers += 1;
    if (!initialized) {
      initialized = true;
      void window.sidebrowser
        .getNativeTheme()
        .then((v) => useNativeThemeStore.getState().setSystemIsDark(v.shouldUseDarkColors))
        .catch(() => {});
    }
    if (unsubIpc === null) {
      unsubIpc = window.sidebrowser.onNativeThemeUpdated((v) => {
        useNativeThemeStore.getState().setSystemIsDark(v.shouldUseDarkColors);
      });
    }
    return () => {
      subscribers = Math.max(0, subscribers - 1);
      if (subscribers === 0 && unsubIpc !== null) {
        unsubIpc();
        unsubIpc = null;
        initialized = false;
      }
    };
  }, []);

  return systemIsDark;
}

export function useTheme(choice: ThemeChoice): 'dark' | 'light' {
  const systemIsDark = useSystemDark();

  // Keep returning a valid ThemeChoice-resolved value even before first OS
  // read — callers that capture the return (currently none) should still see
  // a sensible value. `false` matches the CSS fallback in globals.css
  // (`var(--surface, #1c1e24)` ← dark).
  const effective = resolveTheme(choice, systemIsDark ?? false);

  useEffect(() => {
    // Defer first dataset.theme write until OS value has resolved, so we
    // don't clobber the CSS fallback with a premature opposite value.
    if (systemIsDark === null) return;
    document.documentElement.dataset.theme = effective;
  }, [effective, systemIsDark]);

  return effective;
}
