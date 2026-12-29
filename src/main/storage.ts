/**
 * Settings → Storage (M16): disk usage of the browsing partition and the two
 * cleanup actions. Measured on the owner's profile (2026-10-08): 1.14 GB —
 * Service Worker CacheStorage 376 MB (never auto-evicted; x.com alone
 * 334 MB), HTTP cache 361 MB and Code Cache 363 MB (both self-capped).
 */
import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { Session } from 'electron';
import type { StorageUsage } from '@shared/types';

const STAT_CONCURRENCY = 32;

/** Total size in bytes of every file under `dir` (0 when missing). */
export async function directorySize(dir: string): Promise<number> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  let total = 0;
  const dirs: string[] = [];
  const files: string[] = [];
  for (const e of entries) {
    const p = join(dir, e.name);
    if (e.isDirectory()) dirs.push(p);
    else if (e.isFile()) files.push(p);
  }
  for (let i = 0; i < files.length; i += STAT_CONCURRENCY) {
    const sizes = await Promise.all(
      files.slice(i, i + STAT_CONCURRENCY).map((p) =>
        stat(p).then((s) => s.size, () => 0),
      ),
    );
    for (const sz of sizes) total += sz;
  }
  for (const d of dirs) {
    total += await directorySize(d);
  }
  return total;
}

/**
 * Single-pass measurement across top-level entries of `partitionPath` so the
 * largest subdirectories (Cache, Code Cache, Service Worker) are each walked
 * once instead of twice.
 */
export async function measureStorage(partitionPath: string): Promise<StorageUsage> {
  if (!partitionPath) {
    return { httpCache: 0, codeCache: 0, serviceWorker: 0, other: 0, total: 0 };
  }
  let entries;
  try {
    entries = await readdir(partitionPath, { withFileTypes: true });
  } catch {
    return { httpCache: 0, codeCache: 0, serviceWorker: 0, other: 0, total: 0 };
  }
  let httpCache = 0;
  let codeCache = 0;
  let serviceWorker = 0;
  let other = 0;

  await Promise.all(
    entries.map(async (e) => {
      const p = join(partitionPath, e.name);
      const size = e.isDirectory()
        ? await directorySize(p)
        : e.isFile()
          ? await stat(p).then((s) => s.size, () => 0)
          : 0;
      if (e.isDirectory() && e.name === 'Cache') httpCache += size;
      else if (e.isDirectory() && e.name === 'Code Cache') codeCache += size;
      else if (e.isDirectory() && e.name === 'Service Worker') serviceWorker += size;
      else other += size;
    }),
  );

  return {
    httpCache,
    codeCache,
    serviceWorker,
    other,
    total: httpCache + codeCache + serviceWorker + other,
  };
}

/** Caches only — cookies, localStorage and IndexedDB stay (users stay signed in). */
export async function clearCaches(session: Session): Promise<void> {
  await session.clearCache();
  await session.clearCodeCaches({});
  await session.clearStorageData({ storages: ['cachestorage', 'serviceworkers', 'shadercache'] });
}

/** Everything: caches plus cookies and all site storage (signs out of every site). */
export async function clearAllSiteData(session: Session): Promise<void> {
  await clearCaches(session);
  await session.clearStorageData();
  await session.clearAuthCache();
}
