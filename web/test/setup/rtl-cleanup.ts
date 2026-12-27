import { afterEach } from 'vitest';

/**
 * React Testing Library auto-cleanup for EVERY DOM test file.
 *
 * RTL only self-registers its `afterEach(cleanup)` when a GLOBAL
 * `afterEach` exists (`globals: true`); this repo runs vitest with
 * explicit imports (globals off), so a file that renders without
 * calling `cleanup()` / `autoCleanup()` (web/test/helpers.tsx) leaves
 * every rendered tree MOUNTED after its tests finish. Mounted trees
 * keep their effects alive — e.g. useSyncCatalogProgress's 250 ms
 * status poll (web/src/state/use-sync-catalog-progress.ts) — and when
 * that interval fires after vitest has torn the jsdom environment
 * down, react-dom's dispatchSetState reads `window` and throws
 * `ReferenceError: window is not defined`: an "Unhandled Error" that
 * turns an all-green `vitest run` into exit 1 (install-progress
 * .test.tsx, observed in every loaded full-suite run).
 *
 * Registering the cleanup here restores RTL's documented contract
 * (unmount after each test) for every file, so a new test file cannot
 * reintroduce the leak by forgetting the helper. Node-environment
 * files (no `document`) never load RTL/react-dom.
 */
afterEach(async (): Promise<void> => {
  if (typeof document === 'undefined') {
    return;
  }
  const { cleanup } = await import('@testing-library/react');
  cleanup();
});
