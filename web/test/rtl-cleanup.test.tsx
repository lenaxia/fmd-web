// @vitest-environment jsdom

/**
 * Regression (tsk-daring-hurdle-kicks): every DOM test file unmounts
 * its rendered trees after each test, WITHOUT opting in.
 *
 * Root cause of the install-progress "Unhandled Error" (exit 1 on an
 * all-green suite): vitest runs with globals off, so RTL's
 * self-registering auto-cleanup never installed; files that render
 * without calling cleanup()/autoCleanup() left their trees mounted
 * past the end of the file, and useSyncCatalogProgress's 250 ms status
 * poll fired after the jsdom environment was torn down
 * (`ReferenceError: window is not defined` in dispatchSetState).
 * web/test/setup/rtl-cleanup.ts (a root setupFile) restores the
 * cleanup for every file.
 *
 * Deliberately NO cleanup import and NO autoCleanup() here: the
 * second test FAILS on the pre-fix tree (the first test's tree — and
 * its live poll interval — is still mounted).
 */
import * as React from 'react';
import { describe, expect, it } from 'vitest';
import { render } from '@testing-library/react';
import { useSyncCatalogProgress } from '../src/state/use-sync-catalog-progress';
import { catalogSyncJobId } from '../src/state/ws-protocol';
import type { WsLike } from '../src/state/ws-backfill';

const MODULE_ID = 'f'.repeat(32);

class SilentSocket implements WsLike {
  static closed = 0;
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  send(): void {}
  close(): void {
    SilentSocket.closed += 1;
    this.onclose?.();
  }
}

const lifecycle = { mounted: 0, unmounted: 0 };

function Probe(): React.JSX.Element {
  // The real hook whose interval leaked past teardown.
  useSyncCatalogProgress({
    jobId: catalogSyncJobId(MODULE_ID),
    webSocketFactory: (): WsLike => new SilentSocket(),
  });
  // Effect-order probe: React runs this cleanup only on unmount.
  useLeakProbe();
  return <span data-testid="probe">probe</span>;
}

function useLeakProbe(): void {
  React.useEffect((): (() => void) => {
    lifecycle.mounted += 1;
    return (): void => {
      lifecycle.unmounted += 1;
    };
  }, []);
}

describe('RTL cleanup runs after every DOM test (no per-file opt-in)', (): void => {
  it('mounts a tree with the live sync-progress poll', (): void => {
    render(<Probe />);
    expect(lifecycle.mounted).toBe(1);
    expect(document.querySelectorAll('[data-testid="probe"]')).toHaveLength(1);
  });

  it('the previous test’s tree was unmounted (its effects — the poll — are gone)', (): void => {
    expect(lifecycle.unmounted).toBe(1);
    expect(SilentSocket.closed).toBe(1); // controller.stop() ran with the effect cleanup
    expect(document.querySelectorAll('[data-testid="probe"]')).toHaveLength(0);
  });
});
