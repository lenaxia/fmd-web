// @vitest-environment jsdom
/**
 * Story 20 (S3): the proxy password and the webhook signing secret are
 * write-only. The Settings UI never receives them (`passSet` /
 * `secretSet` only), shows that one is stored, and a save that leaves
 * the field empty OMITS it (the server keeps the stored value); the
 * webhook's explicit "Remove" sends '' (unsigned).
 */
import { describe, expect, it } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { SettingsPage } from '../src/pages/SettingsPage';
import { autoCleanup, FULL_SETTINGS, mockFetch, renderWithProviders, type MockRoute } from './helpers';
import { moduleFixture } from './fixtures';

autoCleanup();

const STORED = {
  ...FULL_SETTINGS,
  proxy: { type: 'HTTP', host: 'p.lan', port: '3128', user: 'op', passSet: true, passState: 'set' },
  webhook: {
    url: 'https://hooks.example/x',
    secretSet: true,
    secretState: 'set',
    events: { chapterDownloaded: true, favoritesDigest: true, failureDigest: true, chapterNew: true, jobFailed: true, health: true },
  },
};

/** Story 49: both secrets stored, sealed, but no key opens them. */
const UNREADABLE = {
  ...STORED,
  proxy: { ...STORED.proxy, passSet: false, passState: 'sealed-unreadable' },
  webhook: { ...STORED.webhook, secretSet: false, secretState: 'sealed-unreadable' },
};

function routes(puts: { path: string; body: unknown }[], stored: object = STORED): MockRoute[] {
  return [
    {
      method: 'GET',
      match: (url): boolean => url.pathname === '/api/modules',
      respond: (): { body: object } => ({ body: { modules: [moduleFixture({ id: '1'.repeat(32), name: 'Alpha' })], count: 1 } }),
    },
    {
      method: 'GET',
      match: (url): boolean => url.pathname === '/api/settings',
      respond: (): { body: object } => ({ body: stored }),
    },
    {
      method: 'PUT',
      match: (url): boolean => url.pathname.startsWith('/api/settings/'),
      respond: (url, body): { body: object } => {
        puts.push({ path: url.pathname, body });
        return { body: stored };
      },
    },
  ];
}

describe('write-only secrets in Settings', (): void => {
  it('global proxy: a stored password is indicated, never prefilled, and omitted when left empty', async (): Promise<void> => {
    const puts: { path: string; body: unknown }[] = [];
    renderWithProviders(<SettingsPage />, { fetch: mockFetch(routes(puts)).fetch });
    const section = await screen.findByTestId('proxy-section');
    await userEvent.click(within(section).getByTestId('proxy-toggle'));
    const editor = await screen.findByTestId('proxy-editor');
    const password = within(editor).getByLabelText('Password');
    expect(password).toHaveValue('');
    expect(password).toHaveAttribute('placeholder', 'stored — leave empty to keep');
    await userEvent.clear(within(editor).getByLabelText('Port'));
    await userEvent.type(within(editor).getByLabelText('Port'), '8080');
    await userEvent.click(within(editor).getByRole('button', { name: 'Save proxy' }));
    await waitFor((): void => {
      expect(puts).toHaveLength(1);
    });
    expect(puts[0]).toEqual({ path: '/api/settings/proxy', body: { type: 'HTTP', host: 'p.lan', port: '8080', user: 'op' } });

    // Typing then erasing the password does NOT clear it (review note 2)…
    await userEvent.type(password, 'x');
    await userEvent.clear(password);
    await userEvent.click(within(editor).getByRole('button', { name: 'Save proxy' }));
    await waitFor((): void => {
      expect(puts).toHaveLength(2);
    });
    expect(puts[1]?.body).not.toHaveProperty('pass');
    // …a new host warns that the stored password is dropped…
    await userEvent.clear(within(editor).getByLabelText('Host'));
    await userEvent.type(within(editor).getByLabelText('Host'), 'other.lan');
    expect(screen.getByTestId('proxy-pass-moved-hint')).toBeVisible();
    // …and the explicit checkbox is the only way to clear it.
    await userEvent.click(within(editor).getByLabelText('Remove the stored password'));
    await userEvent.click(within(editor).getByRole('button', { name: 'Save proxy' }));
    await waitFor((): void => {
      expect(puts).toHaveLength(3);
    });
    expect(puts[2]?.body).toMatchObject({ host: 'other.lan', pass: '' });
  });

  it('webhook: empty secret field keeps the stored secret; "Remove" sends an explicit empty secret', async (): Promise<void> => {
    const puts: { path: string; body: unknown }[] = [];
    renderWithProviders(<SettingsPage />, { fetch: mockFetch(routes(puts)).fetch });
    const secret = await screen.findByTestId('settings-webhook-secret');
    await waitFor((): void => {
      expect(secret).toBeEnabled();
    });
    expect(secret).toHaveValue('');
    expect(secret.getAttribute('placeholder')).toContain('A secret is stored');
    const url = screen.getByTestId('settings-webhook-url');
    // Same url, nothing typed: not dirty. Change the url → the hint says the secret is dropped.
    await userEvent.clear(url);
    await userEvent.type(url, 'https://hooks.example/y');
    expect(screen.getByTestId('settings-webhook-secret-url-hint')).toHaveTextContent('Changing the URL removes the stored secret');
    await userEvent.click(screen.getByTestId('settings-webhook-save'));
    await waitFor((): void => {
      expect(puts).toHaveLength(1);
    });
    expect(puts[0]?.body).toEqual({ url: 'https://hooks.example/y', events: STORED.webhook.events });

    await userEvent.click(screen.getByTestId('settings-webhook-secret-clear'));
    await userEvent.click(screen.getByTestId('settings-webhook-save'));
    await waitFor((): void => {
      expect(puts).toHaveLength(2);
    });
    expect(puts[1]?.body).toMatchObject({ secret: '' });
  });

  it('sealed-unreadable secrets are shown as stored-but-unreadable, never as empty, and a save keeps them', async (): Promise<void> => {
    const puts: { path: string; body: unknown }[] = [];
    renderWithProviders(<SettingsPage />, { fetch: mockFetch(routes(puts, UNREADABLE)).fetch });
    const secret = await screen.findByTestId('settings-webhook-secret');
    await waitFor((): void => {
      expect(secret).toBeEnabled();
    });
    expect(secret.getAttribute('placeholder')).toContain('stored but unreadable');
    expect(screen.getByTestId('settings-webhook-secret-unreadable')).toHaveTextContent("can't be read");
    // The explicit clear is offered (the value IS stored).
    expect(screen.getByTestId('settings-webhook-secret-clear')).toBeInTheDocument();

    const section = await screen.findByTestId('proxy-section');
    await userEvent.click(within(section).getByTestId('proxy-toggle'));
    const editor = await screen.findByTestId('proxy-editor');
    expect(within(editor).getByLabelText('Password')).toHaveAttribute('placeholder', 'stored but unreadable — leave empty to keep');
    expect(within(editor).getByTestId('proxy-pass-unreadable')).toBeVisible();
    await userEvent.clear(within(editor).getByLabelText('Port'));
    await userEvent.type(within(editor).getByLabelText('Port'), '8080');
    await userEvent.click(within(editor).getByRole('button', { name: 'Save proxy' }));
    await waitFor((): void => {
      expect(puts).toHaveLength(1);
    });
    // `pass` omitted: the server keeps the sealed value.
    expect(puts[0]?.body).toEqual({ type: 'HTTP', host: 'p.lan', port: '8080', user: 'op' });
  });
});
