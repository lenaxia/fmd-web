/**
 * Global keyboard layer (search-first IA), installed ONCE at module
 * init — before React's first commit — so a key pressed the moment the
 * page is interactive is never dropped (tsk-mild-rift-hauls: the old
 * `useEffect` listener attached after the first commit, and a '/'
 * pressed between `load` and that effect was lost).
 *
 * - '/' focuses the search-home input from ANYWHERE (except while
 *   typing in another control); if the home isn't the current route
 *   the shortcut navigates there first (back restores the context).
 *   Neither step needs React: navigation is a hash write the shell
 *   reads on mount, and the focus request rides the PENDING flag of
 *   the search-focus bus (consumed by the home's mount effect).
 * - Cmd/Ctrl+K toggles the command palette. The palette lives in the
 *   shell's state, so a toggle that arrives before the shell binds is
 *   held and replayed exactly once when it does.
 *
 * The shell binds its live state with `bindShell` (from a layout
 * effect) and flags `markAppReady` once mounted — `data-app-ready` on
 * <html> is the deterministic "shell is interactive" signal the e2e
 * specs wait on.
 */
import { navigate, parseHash, type Route } from '../router';
import { requestSearchFocus } from './search-focus';

export interface ShellBinding {
  readonly paletteOpen: boolean;
  readonly onTogglePalette: () => void;
}

export const APP_READY_ATTRIBUTE = 'data-app-ready';

let shell: ShellBinding | null = null;
let pendingPaletteToggles = 0;
let installedOn: Window | null = null;

/**
 * '/' targets the search home only when it is (or will be) the active
 * view — the site entries view, the picker (?sites=) and the parity
 * union view (?allsites=) are site-first states that the shortcut
 * deliberately leaves (back restores them).
 */
export function isSearchHomeRoute(hash: string): boolean {
  const current: Route = parseHash(hash);
  return (
    current.name === 'browse' &&
    current.query['site'] === undefined &&
    current.query['catalog'] === undefined &&
    current.query['allsites'] === undefined &&
    current.query['sites'] === undefined
  );
}

function isTypingTarget(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLElement &&
    (target.tagName === 'INPUT' ||
      target.tagName === 'TEXTAREA' ||
      target.tagName === 'SELECT' ||
      target.isContentEditable)
  );
}

function onKeyDown(event: KeyboardEvent): void {
  const key: string = event.key;
  if ((event.metaKey || event.ctrlKey) && (key === 'k' || key === 'K')) {
    event.preventDefault();
    if (shell === null) {
      pendingPaletteToggles += 1;
    } else {
      shell.onTogglePalette();
    }
    return;
  }
  // Before the shell binds the palette cannot be open (its state starts
  // closed) unless a held toggle will open it.
  const paletteOpen: boolean =
    shell === null ? pendingPaletteToggles % 2 === 1 : shell.paletteOpen;
  if (key === '/' && !paletteOpen) {
    if (isTypingTarget(event.target)) {
      return; // '/' is a literal character in another control
    }
    event.preventDefault();
    if (!isSearchHomeRoute(globalThis.location.hash)) {
      navigate('browse', {});
    }
    requestSearchFocus();
  }
}

/**
 * Idempotent: one listener per window, attached synchronously. It lives
 * for the life of the page: unmounting the shell only unbinds the shell,
 * so '/' still writes `#/browse` afterwards. That is intended for the SPA
 * root; a test that needs a clean slate calls resetGlobalShortcutsForTest.
 */
export function installGlobalShortcuts(win: Window): void {
  if (installedOn === win) {
    return;
  }
  if (installedOn !== null) {
    installedOn.removeEventListener('keydown', onKeyDown);
  }
  installedOn = win;
  win.addEventListener('keydown', onKeyDown);
}

/**
 * The shell's live state (re-bound on every change). Toggles held
 * from before the first bind replay here, once. Returns the unbind.
 */
export function bindShell(binding: ShellBinding): () => void {
  shell = binding;
  if (pendingPaletteToggles > 0) {
    const replay: number = pendingPaletteToggles;
    pendingPaletteToggles = 0;
    for (let i = 0; i < replay; i += 1) {
      binding.onTogglePalette();
    }
  }
  return (): void => {
    if (shell === binding) {
      shell = null;
    }
  };
}

export function markAppReady(doc: Document): () => void {
  doc.documentElement.setAttribute(APP_READY_ATTRIBUTE, 'true');
  return (): void => {
    doc.documentElement.removeAttribute(APP_READY_ATTRIBUTE);
  };
}

/** Test seam: drop the listener and all held state. */
export function resetGlobalShortcutsForTest(): void {
  if (installedOn !== null) {
    installedOn.removeEventListener('keydown', onKeyDown);
  }
  installedOn = null;
  shell = null;
  pendingPaletteToggles = 0;
}
