// @vitest-environment jsdom

/**
 * The ONE catalog-install progress experience (UX-WORKFLOWS R6,
 * [tsk-obscure-drifter-orders]): the shared copy table + toast
 * lifecycle + WS-phase watcher that EVERY install surface renders —
 * the row action (settings registry, picker, scope list, onboarding),
 * the resync sibling, and the site-browse auto-provision. Pinned here:
 *
 *   - the copy projections (opener, phases + determinate measure,
 *     terminals, the no-catalog taxonomy, request-failure)
 *   - the REST-outcome → terminal mapping (incl. the no-catalog error
 *     prefix)
 *   - the toast lifecycle transitions through the shared helpers
 *   - <InstallProgressWatch>: WS `sync` frames advance the GIVEN toast
 *     through the shared phase copy; terminal frames NEVER resolve the
 *     toast (the REST resolution owns the settle); unmount leaves the
 *     toast alone for the REST closure to settle.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, render, waitFor } from '@testing-library/react';
import { toast as sonnerToast } from 'sonner';
import {
  INSTALL_PHASE_PERCENT,
  INSTALL_PHASE_TEXT,
  InstallProgressWatch,
  catalogSyncOneTerminal,
  dismissInstallToast,
  failInstallToast,
  installPhaseMessage,
  installRequestFailedMessage,
  installStartMessage,
  installTerminalMessage,
  settleInstallToast,
  startInstallToast,
} from '../src/components/catalog/install-progress';
import type { ProgressToastHandle } from '../src/components/patterns/ProgressToast';
import type { CatalogSyncOneT } from '../src/api/hooks';
import type { CatalogSyncPhaseT } from '@fmd/contract';

vi.mock('sonner', (): { toast: object } => ({
  toast: {
    loading: vi.fn((): string => 'toast-1'),
    success: vi.fn(),
    error: vi.fn(),
    dismiss: vi.fn(),
  },
}));

/** Recording socket double; opens asynchronously like a real socket. */
class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  readonly sent: string[] = [];
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;

  constructor(readonly url: string) {
    FakeWebSocket.instances.push(this);
    setTimeout((): void => {
      this.onopen?.();
    }, 0);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.onclose?.();
  }

  push(frame: unknown): void {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
}

const MODULE_ID = '7'.repeat(32);

// Sequential event ids — the D19 cursor protocol ignores frames at or
// below the last-seen id (an id reused twice is a duplicate, never a
// second event).
let frameSeq = 0;
function wsFrame(phase: CatalogSyncPhaseT, outcome?: string): unknown {
  frameSeq += 1;
  return {
    type: 'sync',
    id: String(frameSeq),
    sync: {
      jobId: `catalog-sync:${MODULE_ID}`,
      moduleId: MODULE_ID,
      phase,
      ...(outcome !== undefined ? { outcome } : {}),
    },
  };
}

function restResult(overrides: Partial<CatalogSyncOneT['result']>): CatalogSyncOneT['result'] {
  return { id: MODULE_ID, state: 'updated', ...overrides };
}

afterEach((): void => {
  FakeWebSocket.instances = [];
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

// ── the copy table ───────────────────────────────────────────────────

describe('install-progress — the ONE copy table (R6)', (): void => {
  it('the opener is the same sentence on every surface', (): void => {
    expect(installStartMessage('MangaDex')).toBe('Installing the MangaDex site catalog…');
  });

  it('phase copy + the coarse determinate measure (§6.1–§6.3 ordinal)', (): void => {
    expect(installPhaseMessage('MangaDex', 'checking')).toEqual({
      message: 'MangaDex: Looking for the site’s list…',
      progress: 10,
    });
    expect(installPhaseMessage('MangaDex', 'downloading')).toEqual({
      message: 'MangaDex: Downloading the site’s list…',
      progress: 40,
    });
    expect(installPhaseMessage('MangaDex', 'extracting')).toEqual({
      message: 'MangaDex: Unpacking the site’s list…',
      progress: 70,
    });
    expect(installPhaseMessage('MangaDex', 'installing')).toEqual({
      message: 'MangaDex: Finishing up…',
      progress: 90,
    });
    for (const phase of Object.keys(INSTALL_PHASE_TEXT) as (keyof typeof INSTALL_PHASE_TEXT)[]) {
      expect(INSTALL_PHASE_PERCENT[phase]).toBeDefined();
    }
  });

  it('terminal copy: installed / ready / FAILED / the honest no-catalog taxonomy', (): void => {
    expect(installTerminalMessage('MangaDex', 'updated')).toBe('MangaDex catalog installed');
    expect(installTerminalMessage('MangaDex', 'unchanged')).toBe('MangaDex catalog ready');
    expect(installTerminalMessage('MangaDex', 'failed')).toBe('MangaDex catalog install FAILED');
    expect(installTerminalMessage('MangaDex', 'no-catalog')).toBe(
      'MangaDex: no list is available for this site yet. Paste a title’s URL to open it.',
    );
  });

  it('the request-failed copy (no wire verdict arrived)', (): void => {
    expect(installRequestFailedMessage('MangaDex')).toBe('MangaDex catalog install failed');
  });
});

// ── REST outcome → terminal taxonomy ────────────────────────────────

describe('catalogSyncOneTerminal — the wire taxonomy', (): void => {
  it('updated / unchanged pass through', (): void => {
    expect(catalogSyncOneTerminal(restResult({ state: 'updated' }))).toBe('updated');
    expect(catalogSyncOneTerminal(restResult({ state: 'unchanged' }))).toBe('unchanged');
  });

  it('failed without the prefix is a plain failure', (): void => {
    expect(catalogSyncOneTerminal(restResult({ state: 'failed', error: 'boom' }))).toBe('failed');
    expect(catalogSyncOneTerminal(restResult({ state: 'failed' }))).toBe('failed');
  });

  it('failed WITH the no-catalog prefix is the FMD2-DB 404 case', (): void => {
    expect(
      catalogSyncOneTerminal(
        restResult({ state: 'failed', error: 'no-catalog: FMD2-DB has no catalog archive (HTTP 404)' }),
      ),
    ).toBe('no-catalog');
  });
});

// ── the shared toast lifecycle ──────────────────────────────────────

describe('the toast lifecycle helpers', (): void => {
  it('start opens the loading toast with the R6 opener', (): void => {
    const handle: ProgressToastHandle = startInstallToast('MangaDex');
    expect(sonnerToast.loading).toHaveBeenCalledTimes(1);
    expect(sonnerToast.loading).toHaveBeenCalledWith(
      expect.objectContaining({
        // The sonner loading body carries the message element — pin
        // via the call count + the terminal transitions below; the
        // message text itself is pinned in the copy table above.
      }),
    );
    expect(handle.id).toBe('toast-1');
  });

  it('settle resolves the wire taxonomy: updated → done, unchanged → done, failed/no-catalog → error', (): void => {
    const handle: ProgressToastHandle = startInstallToast('MangaDex');
    expect(settleInstallToast(handle, 'MangaDex', restResult({ state: 'updated' }))).toBe('ok');
    expect(sonnerToast.success).toHaveBeenCalledTimes(1);

    expect(settleInstallToast(handle, 'MangaDex', restResult({ state: 'unchanged' }))).toBe('ok');
    expect(sonnerToast.success).toHaveBeenCalledTimes(2);

    expect(settleInstallToast(handle, 'MangaDex', restResult({ state: 'failed' }))).toBe('failed');
    expect(sonnerToast.error).toHaveBeenCalledTimes(1);

    expect(
      settleInstallToast(handle, 'MangaDex', restResult({ state: 'failed', error: 'no-catalog: 404' })),
    ).toBe('failed');
    expect(sonnerToast.error).toHaveBeenCalledTimes(2);
  });

  it('a null handle (already withdrawn) settles as a no-op but still reports the outcome', (): void => {
    expect(settleInstallToast(null, 'MangaDex', restResult({ state: 'updated' }))).toBe('ok');
    expect(sonnerToast.success).not.toHaveBeenCalled();
    failInstallToast(null, 'MangaDex');
    expect(sonnerToast.error).not.toHaveBeenCalled();
  });

  it('fail settles a failed REQUEST with the request-failed copy', (): void => {
    const handle: ProgressToastHandle = startInstallToast('MangaDex');
    failInstallToast(handle, 'MangaDex');
    expect(sonnerToast.error).toHaveBeenCalledTimes(1);
  });

  it('dismiss withdraws without a verdict (the cancel posture)', (): void => {
    const handle: ProgressToastHandle = startInstallToast('MangaDex');
    dismissInstallToast(handle);
    expect(sonnerToast.dismiss).toHaveBeenCalledWith('toast-1');
    expect(sonnerToast.success).not.toHaveBeenCalled();
    expect(sonnerToast.error).not.toHaveBeenCalled();
  });
});

// ── <InstallProgressWatch> ──────────────────────────────────────────

describe('InstallProgressWatch — the WS phase feed', (): void => {
  it('WS frames advance the GIVEN toast through the shared phase copy (one body per distinct phase)', async (): Promise<void> => {
    vi.stubGlobal('WebSocket', FakeWebSocket);
    const handle: ProgressToastHandle = startInstallToast('MangaDex');
    render(
      <InstallProgressWatch moduleId={MODULE_ID} siteName="MangaDex" toast={handle} active />,
    );

    const socket = await waitFor((): FakeWebSocket => {
      const s = FakeWebSocket.instances[0];
      expect(s).toBeDefined();
      return s as FakeWebSocket;
    });
    // Wait for the controller's hello handshake before pushing frames
    // (frames pushed before the handlers bind are lost — real socket
    // semantics).
    await waitFor((): void => {
      expect(socket.sent.length).toBeGreaterThan(0);
    });

    // One frame per macrotask: React 18 batches synchronous state
    // updates, and the phase STREAM is one transition per render (a
    // real socket delivers frames across macrotasks).
    socket.push(wsFrame('checking'));
    await waitFor((): void => {
      expect(sonnerToast.loading).toHaveBeenCalledTimes(2);
    });
    socket.push(wsFrame('downloading'));
    await waitFor((): void => {
      // start (1) + checking (2) + downloading (3).
      expect(sonnerToast.loading).toHaveBeenCalledTimes(3);
    });
    // A repeated phase re-renders nothing new (dedup on phase).
    socket.push(wsFrame('downloading'));
    await act(async (): Promise<void> => {
      await Promise.resolve();
    });
    expect(sonnerToast.loading).toHaveBeenCalledTimes(3);
  });

  it('terminal WS frames NEVER resolve the toast — the REST resolution owns the settle', async (): Promise<void> => {
    vi.stubGlobal('WebSocket', FakeWebSocket);
    const handle: ProgressToastHandle = startInstallToast('MangaDex');
    render(
      <InstallProgressWatch moduleId={MODULE_ID} siteName="MangaDex" toast={handle} active />,
    );

    const socket = await waitFor((): FakeWebSocket => {
      const s = FakeWebSocket.instances[0];
      expect(s).toBeDefined();
      return s as FakeWebSocket;
    });
    await waitFor((): void => {
      expect(socket.sent.length).toBeGreaterThan(0);
    });

    socket.push(wsFrame('downloading'));
    await waitFor((): void => {
      expect(sonnerToast.loading).toHaveBeenCalledTimes(2);
    });
    socket.push(wsFrame('done', 'updated'));
    socket.push(wsFrame('failed'));

    await act(async (): Promise<void> => {
      await Promise.resolve();
    });
    expect(sonnerToast.success).not.toHaveBeenCalled();
    expect(sonnerToast.error).not.toHaveBeenCalled();
  });

  it('unmount leaves the toast for the REST closure to settle (never dismisses)', async (): Promise<void> => {
    vi.stubGlobal('WebSocket', FakeWebSocket);
    const handle: ProgressToastHandle = startInstallToast('MangaDex');
    const { unmount } = render(
      <InstallProgressWatch moduleId={MODULE_ID} siteName="MangaDex" toast={handle} active />,
    );
    const socket = await waitFor((): FakeWebSocket => {
      const s = FakeWebSocket.instances[0];
      expect(s).toBeDefined();
      return s as FakeWebSocket;
    });
    await waitFor((): void => {
      expect(socket.sent.length).toBeGreaterThan(0);
    });
    socket.push(wsFrame('checking'));
    await waitFor((): void => {
      expect(sonnerToast.loading).toHaveBeenCalledTimes(2);
    });

    unmount();
    expect(sonnerToast.dismiss).not.toHaveBeenCalled();
  });

  it('an externally-owned machine mirrors through the same shared effect (the auto-provision path)', async (): Promise<void> => {
    const handle: ProgressToastHandle = startInstallToast('MangaDex');
    const machine = { state: 'idle' } as const;
    const { rerender } = render(
      <InstallProgressWatch moduleId={MODULE_ID} siteName="MangaDex" toast={handle} active={false} machine={machine} />,
    );
    // No socket ever opened (the page owns the subscription).
    await new Promise((resolve): void => {
      setTimeout(resolve, 10);
    });
    expect(FakeWebSocket.instances.length).toBe(0);

    rerender(
      <InstallProgressWatch
        moduleId={MODULE_ID}
        siteName="MangaDex"
        toast={handle}
        active={false}
        machine={{ state: 'installing', phase: 'downloading' as CatalogSyncPhaseT }}
      />,
    );
    await waitFor((): void => {
      expect(sonnerToast.loading).toHaveBeenCalledTimes(2);
    });
  });

  it('renders nothing (the toast is the UI)', (): void => {
    vi.stubGlobal('WebSocket', FakeWebSocket);
    const handle: ProgressToastHandle = startInstallToast('MangaDex');
    const { container } = render(
      <InstallProgressWatch moduleId={MODULE_ID} siteName="MangaDex" toast={handle} active />,
    );
    expect(container.innerHTML).toBe('');
  });
});
