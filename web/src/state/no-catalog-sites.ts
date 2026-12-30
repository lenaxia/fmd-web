/**
 * D-14 (desktop lens): sites whose catalog install answered "no list is
 * available" (FMD2-DB publishes no catalog for them, e.g. MangaPill).
 * The row used to keep offering Install catalog, which failed the same
 * way every time. Once a site answers no-catalog, every surface showing
 * that row swaps the button for the honest next step: open its titles
 * by URL.
 *
 * Session-scoped on purpose (module-level store + useSyncExternalStore,
 * the recents pattern without storage): FMD2-DB may publish a list
 * later, and a reload offers the install again.
 */
import { useSyncExternalStore } from 'react';

let noCatalog: ReadonlySet<string> = new Set();
const listeners = new Set<() => void>();

export function markNoCatalog(moduleId: string): void {
  if (noCatalog.has(moduleId)) return;
  noCatalog = new Set([...noCatalog, moduleId]);
  for (const listener of listeners) listener();
}

/** Test seam: forget every no-catalog answer. */
export function resetNoCatalogSites(): void {
  noCatalog = new Set();
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return (): void => {
    listeners.delete(listener);
  };
}

export function useNoCatalogSites(): ReadonlySet<string> {
  return useSyncExternalStore(subscribe, (): ReadonlySet<string> => noCatalog);
}
