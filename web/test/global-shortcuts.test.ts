// @vitest-environment jsdom
/**
 * tsk-mild-rift-hauls: the '/' and Cmd/Ctrl+K layer listens from module
 * init, before the shell's first commit. A key pressed before the shell
 * binds must still take effect: '/' navigates and leaves a pending
 * focus request for the search home; Cmd/Ctrl+K is held and replayed
 * once the shell binds. The typing and open-palette guards still hold.
 * (The browser-level race is the stress spec in e2e/search-home.spec.ts.)
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  APP_READY_ATTRIBUTE,
  bindShell,
  installGlobalShortcuts,
  isSearchHomeRoute,
  markAppReady,
  resetGlobalShortcutsForTest,
} from '../src/state/global-shortcuts';
import { consumeSearchFocusRequest } from '../src/state/search-focus';

function press(key: string, init: KeyboardEventInit = {}, target: EventTarget = window): KeyboardEvent {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(event);
  return event;
}

beforeEach((): void => {
  resetGlobalShortcutsForTest();
  consumeSearchFocusRequest();
  window.location.hash = '#/downloads';
});

afterEach((): void => {
  resetGlobalShortcutsForTest();
  consumeSearchFocusRequest();
  document.body.innerHTML = '';
});

describe('global shortcuts before the shell binds', (): void => {
  it("'/' navigates to the search home and leaves a pending focus request", (): void => {
    installGlobalShortcuts(window);
    const event = press('/');
    expect(event.defaultPrevented).toBe(true);
    expect(window.location.hash).toBe('#/browse');
    expect(consumeSearchFocusRequest()).toBe(true);
  });

  it('Cmd/Ctrl+K is held and replayed exactly once on bind', (): void => {
    installGlobalShortcuts(window);
    press('k', { ctrlKey: true });
    let toggles = 0;
    const unbind = bindShell({ paletteOpen: false, onTogglePalette: (): void => { toggles += 1; } });
    expect(toggles).toBe(1);
    unbind();
    bindShell({ paletteOpen: false, onTogglePalette: (): void => { toggles += 1; } });
    expect(toggles).toBe(1);
  });

  it("'/' after a held Cmd/Ctrl+K is the palette's, not the shortcut's", (): void => {
    installGlobalShortcuts(window);
    press('K', { metaKey: true });
    const event = press('/');
    expect(event.defaultPrevented).toBe(false);
    expect(window.location.hash).toBe('#/downloads');
    expect(consumeSearchFocusRequest()).toBe(false);
  });

  it('installing twice keeps a single listener', (): void => {
    installGlobalShortcuts(window);
    installGlobalShortcuts(window);
    press('k', { ctrlKey: true });
    press('k', { ctrlKey: true });
    let toggles = 0;
    bindShell({ paletteOpen: false, onTogglePalette: (): void => { toggles += 1; } });
    expect(toggles).toBe(2);
  });
});

describe('global shortcuts with the shell bound', (): void => {
  it("'/' inside another control is a literal character", (): void => {
    installGlobalShortcuts(window);
    bindShell({ paletteOpen: false, onTogglePalette: (): void => {} });
    const input = document.createElement('input');
    document.body.append(input);
    const event = press('/', {}, input);
    expect(event.defaultPrevented).toBe(false);
    expect(window.location.hash).toBe('#/downloads');
    expect(consumeSearchFocusRequest()).toBe(false);
  });

  it("'/' does nothing while the palette is open; Cmd/Ctrl+K toggles live", (): void => {
    installGlobalShortcuts(window);
    let toggles = 0;
    bindShell({ paletteOpen: true, onTogglePalette: (): void => { toggles += 1; } });
    expect(press('/').defaultPrevented).toBe(false);
    expect(window.location.hash).toBe('#/downloads');
    press('k', { ctrlKey: true });
    expect(toggles).toBe(1);
  });

  it("'/' on the search home focuses without navigating", (): void => {
    window.location.hash = '#/browse';
    installGlobalShortcuts(window);
    bindShell({ paletteOpen: false, onTogglePalette: (): void => {} });
    press('/');
    expect(window.location.hash).toBe('#/browse');
    expect(consumeSearchFocusRequest()).toBe(true);
  });
});

describe('isSearchHomeRoute / markAppReady', (): void => {
  it('site-first states are not the search home', (): void => {
    expect(isSearchHomeRoute('#/browse')).toBe(true);
    expect(isSearchHomeRoute('#/browse?site=x')).toBe(false);
    expect(isSearchHomeRoute('#/browse?catalog=x')).toBe(false);
    expect(isSearchHomeRoute('#/browse?allsites=1')).toBe(false);
    expect(isSearchHomeRoute('#/browse?sites=1')).toBe(false);
    expect(isSearchHomeRoute('#/downloads')).toBe(false);
  });

  it('sets and clears data-app-ready on <html>', (): void => {
    const clear = markAppReady(document);
    expect(document.documentElement.getAttribute(APP_READY_ATTRIBUTE)).toBe('true');
    clear();
    expect(document.documentElement.hasAttribute(APP_READY_ATTRIBUTE)).toBe(false);
  });
});
