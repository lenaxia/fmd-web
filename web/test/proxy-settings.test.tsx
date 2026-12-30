// @vitest-environment jsdom
/**
 * Settings → proxy rendering tests (§9/§10, §5.4 SetProxy parity, D2
 * §5.11): the global proxy editor (typed config, Save → PUT
 * /api/settings/proxy), the browser sidecar profile badge, and the
 * per-module proxy override — plus the Settings → Modules 'requires
 * browser' badge surface over a mock fetch (fully offline).
 */
import { describe, expect, it } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ProxySettingsSection } from '../src/components/ProxySettings';
import { SettingsPage } from '../src/pages/SettingsPage';
import { autoCleanup, FULL_SETTINGS, mockFetch, renderWithProviders, type MockRoute } from './helpers';
import { moduleFixture } from './fixtures';

autoCleanup();

describe('ProxySettingsSection (inline expandable box + sidecar badge)', (): void => {
  it('renders collapsed: summary + sidecar badge; the editor fields are hidden until the header expands', async (): Promise<void> => {
    const routes: MockRoute[] = [
      {
        method: 'GET',
        match: (url): boolean => url.pathname === '/api/settings',
        respond: (): { body: object } => ({
          body: { ...FULL_SETTINGS },
        }),
      },
    ];
    const { fetch } = mockFetch(routes);
    renderWithProviders(<ProxySettingsSection />, { fetch });
    expect(await screen.findByTitle(/browser profile .*not active/i)).toHaveTextContent('browser sidecar: off');
    // Collapsed by default: a one-line summary, NOT the editor.
    expect(screen.getByTestId('proxy-summary')).toHaveTextContent('none');
    expect(screen.queryByLabelText('Host')).not.toBeInTheDocument();
    const toggle = screen.getByTestId('proxy-toggle');
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await userEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    const editor = screen.getByTestId('proxy-editor');
    expect(within(editor).getByLabelText('Type')).toHaveValue('');
    expect(within(editor).getByLabelText('Host')).toBeDisabled();
    expect(within(editor).getByLabelText('Port')).toBeDisabled();
    expect(within(editor).getByRole('button', { name: 'Save proxy' })).toBeDisabled(); // nothing drafted yet
  });

  it('renders the enabled sidecar badge when the profile is active', async (): Promise<void> => {
    const routes: MockRoute[] = [
      {
        method: 'GET',
        match: (url): boolean => url.pathname === '/api/settings',
        respond: (): { body: object } => ({
          body: {
            ...FULL_SETTINGS,
            browser: { enabled: true, url: 'http://flaresolverr:8191' },
          },
        }),
      },
    ];
    const { fetch } = mockFetch(routes);
    renderWithProviders(<ProxySettingsSection />, { fetch });
    expect(await screen.findByTitle(/profile active/i)).toHaveTextContent('browser sidecar: enabled');
  });

  it('edits a SOCKS5 config inside the expanded box and PUTs the five-string body on Save', async (): Promise<void> => {
    const putBodies: unknown[] = [];
    const routes: MockRoute[] = [
      {
        method: 'GET',
        match: (url): boolean => url.pathname === '/api/settings',
        respond: (): { body: object } => ({
          body: { ...FULL_SETTINGS },
        }),
      },
      {
        method: 'PUT',
        match: (url): boolean => url.pathname === '/api/settings/proxy',
        respond: (_url, body): { body: object } => {
          putBodies.push(body);
          return { body: { ...FULL_SETTINGS, proxy: { ...(body as object), passSet: true, passState: 'set' } } };
        },
      },
    ];
    const { fetch } = mockFetch(routes);
    renderWithProviders(<ProxySettingsSection />, { fetch });

    await screen.findByTitle(/not active/i);
    const user = userEvent.setup();
    await user.click(screen.getByTestId('proxy-toggle'));
    const editor = screen.getByTestId('proxy-editor');
    await user.selectOptions(within(editor).getByLabelText('Type'), 'SOCKS5');
    await user.type(within(editor).getByLabelText('Host'), 'proxy.example');
    await user.type(within(editor).getByLabelText('Port'), '1080');
    await user.type(within(editor).getByLabelText('User'), 'u');
    await user.type(within(editor).getByLabelText('Password'), 'pw');
    await user.click(within(editor).getByRole('button', { name: 'Save proxy' }));
    await waitFor((): void => {
      expect(putBodies).toHaveLength(1);
    });
    expect(putBodies[0]).toEqual({ type: 'SOCKS5', host: 'proxy.example', port: '1080', user: 'u', pass: 'pw' });
    expect(await screen.findByRole('status')).toHaveTextContent(/Global proxy: SOCKS5 proxy\.example:1080/);
  });
  it('L-04: right after Save the form, the summary and the type keep the saved proxy (no "none" until reload)', async (): Promise<void> => {
    // The GET answers the PRE-save snapshot on purpose: the editor must
    // show the PUT response, not a stale cache or a refetch race.
    const routes: MockRoute[] = [
      {
        method: 'GET',
        match: (url): boolean => url.pathname === '/api/settings',
        respond: (): { body: object } => ({ body: { ...FULL_SETTINGS } }),
      },
      {
        method: 'PUT',
        match: (url): boolean => url.pathname === '/api/settings/proxy',
        respond: (): { body: object } => ({
          body: {
            ...FULL_SETTINGS,
            proxy: { type: 'HTTP', host: '127.0.0.1', port: '3522', user: '', passSet: false, passState: 'unset' },
          },
        }),
      },
    ];
    const { fetch } = mockFetch(routes);
    renderWithProviders(<ProxySettingsSection />, { fetch });
    await screen.findByTitle(/not active/i);
    const user = userEvent.setup();
    await user.click(screen.getByTestId('proxy-toggle'));
    const editor = screen.getByTestId('proxy-editor');
    await user.selectOptions(within(editor).getByLabelText('Type'), 'HTTP');
    await user.type(within(editor).getByLabelText('Host'), '127.0.0.1');
    await user.type(within(editor).getByLabelText('Port'), '3522');
    await user.click(within(editor).getByRole('button', { name: 'Save proxy' }));
    expect(await screen.findByRole('status')).toHaveTextContent(/Global proxy: HTTP 127\.0\.0\.1:3522/);
    expect(within(editor).getByLabelText('Type')).toHaveValue('HTTP');
    expect(within(editor).getByLabelText('Host')).toHaveValue('127.0.0.1');
    expect(within(editor).getByLabelText('Port')).toHaveValue('3522');
    expect(screen.getByTestId('proxy-summary')).toHaveTextContent('HTTP 127.0.0.1:3522');
  });
});

describe('Settings page: proxy section + module capability badges + override', (): void => {
  it('lists modules with the requires-browser badge and saves a module proxy override', async (): Promise<void> => {
    const moduleBodies: unknown[] = [];
    const routes: MockRoute[] = [
      {
        method: 'GET',
        match: (url): boolean => url.pathname === '/api/modules',
        respond: (): { body: object } => ({
          body: {
            modules: [
              moduleFixture({
                id: 'a'.repeat(32),
                name: 'BrowserSite',
                capabilities: {
                  requires_subprocess: false,
                  requires_browser: true,
                  bypass_python_gated: false,
                  requires_imagepuzzle: false,
                  requires_mangafoxwatermark: false,
                  events: [],
                  known_broken_flags: ['madara.run_html_load'],
                  live_scrape_fallback: false,
                },
              }),
            ],
            count: 1,
          },
        }),
      },
      {
        method: 'GET',
        match: (url): boolean => url.pathname === '/api/settings',
        respond: (): { body: object } => ({
          body: { ...FULL_SETTINGS },
        }),
      },
      {
        method: 'PUT',
        match: (url): boolean => url.pathname.startsWith('/api/modules/'),
        respond: (_url, body): { body: object } => {
          moduleBodies.push(body);
          return { body: moduleFixture({ id: 'a'.repeat(32), name: 'BrowserSite', proxy: { type: 'HTTP', host: 'p', port: '8080', user: '', passSet: false, passState: 'unset' } }) };
        },
      },
    ];
    const { fetch } = mockFetch(routes);
    renderWithProviders(<SettingsPage />, { fetch });

    // the §5.10 badge surface: requires browser + known-broken flag
    expect(await screen.findByTitle(/browser\/antibot sidecar profile/)).toHaveTextContent('needs browser');
    expect(screen.getByTitle(/madara\.run_html_load/)).toHaveTextContent('known broken: madara.run_html_load');
    // the proxy section is on the page
    expect(screen.getByRole('region', { name: 'Proxy settings' })).toBeInTheDocument();

    // open the module editor and save an override (scoped to the
    // module list — the collapsed global proxy box header carries no
    // "Configure" trigger, but scoping keeps the query unambiguous)
    const user = userEvent.setup();
    const moduleList = await screen.findByLabelText('Sites');
    await user.click(within(moduleList).getByRole('button', { name: 'Configure' }));
    const overrideForm = await screen.findByRole('form', { name: /Proxy override for BrowserSite/ });
    const overrideCheckbox = within(overrideForm).getByLabelText(/Site proxy override/) as HTMLInputElement;
    expect(overrideCheckbox.checked).toBe(false);
    await user.click(overrideCheckbox);
    await user.selectOptions(within(overrideForm).getByLabelText('Type'), 'HTTP');
    await user.type(within(overrideForm).getByLabelText('Host'), 'p');
    await user.type(within(overrideForm).getByLabelText('Port'), '8080');
    await user.click(within(overrideForm).getByRole('button', { name: 'Save site proxy' }));
    await waitFor((): void => {
      expect(moduleBodies).toHaveLength(1);
    });
    expect(moduleBodies[0]).toEqual({ proxy: { type: 'HTTP', host: 'p', port: '8080', user: '' } });
  });

  it('unchecked override saves an explicit null (inherit the global proxy)', async (): Promise<void> => {
    const moduleBodies: unknown[] = [];
    const routes: MockRoute[] = [
      {
        method: 'GET',
        match: (url): boolean => url.pathname === '/api/modules',
        respond: (): { body: object } => ({
          body: {
            modules: [
              moduleFixture({
                id: 'b'.repeat(32),
                name: 'OverriddenSite',
                proxy: { type: 'SOCKS4', host: 's', port: '1080', user: '', passSet: false, passState: 'unset' },
              }),
            ],
            count: 1,
          },
        }),
      },
      {
        method: 'GET',
        match: (url): boolean => url.pathname === '/api/settings',
        respond: (): { body: object } => ({
          body: { ...FULL_SETTINGS },
        }),
      },
      {
        method: 'PUT',
        match: (url): boolean => url.pathname.startsWith('/api/modules/'),
        respond: (_url, body): { body: object } => {
          moduleBodies.push(body);
          return { body: moduleFixture({ id: 'b'.repeat(32), name: 'OverriddenSite', proxy: null }) };
        },
      },
    ];
    const { fetch } = mockFetch(routes);
    renderWithProviders(<SettingsPage />, { fetch });

    const user = userEvent.setup();
    const moduleList = await screen.findByLabelText('Sites');
    await user.click(within(moduleList).getByRole('button', { name: 'Configure' }));
    const overrideForm = await screen.findByRole('form', { name: /Proxy override for OverriddenSite/ });
    const overrideCheckbox = within(overrideForm).getByLabelText(/Site proxy override/) as HTMLInputElement;
    expect(overrideCheckbox.checked).toBe(true); // the module carries an override
    await user.click(overrideCheckbox); // unchecked → inherit global
    await user.click(within(overrideForm).getByRole('button', { name: 'Save site proxy' }));
    await waitFor((): void => {
      expect(moduleBodies).toHaveLength(1);
    });
    expect(moduleBodies[0]).toEqual({ proxy: null });
  });
});
