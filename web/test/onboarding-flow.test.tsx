// @vitest-environment jsdom

/**
 * Onboarding flow ([salted-pintail-shines]): the welcome-surface UI
 * contract —
 *
 * - FLAG GATING: the first-run card renders on the EMPTY inbox (new
 *   view) only while the one server-side completion flag is false;
 *   completed/error/absent settings never show it; the archive view
 *   and a non-empty feed never show it;
 * - CARD ACTIONS: open navigates to ?welcome=1&step=sites (URL truth);
 *   Skip fires PUT /api/settings/onboarding {completed:true};
 * - STEP ORDER + URL TRUTH: ?step= is the step (sites default, invalid
 *   falls back); the step links are shareable hashes; files→notify;
 * - STEP 1: the curated starter set renders registry-joined, a
 *   known-dead site dims (data-unavailable, never disabled), Install
 *   provisions each selected missing catalog via the EXISTING
 *   per-site POST /api/sync/catalog/:id, seeds the preferred-sites
 *   allowlist (union, appended), and the FMD2 import escape hatch
 *   links the Settings import card;
 * - STEP 2: display-only — the deployment-level library root, the
 *   format default from settings, the rendered EXAMPLE filename per
 *   the frozen convention, and the one-line cadence pointer;
 * - STEP 3: the embedded webhook surface seeds from settings, saves
 *   the full group (current events carried), test-sends, and Finish
 *   sets the flag + lands focused on Browse's paste box.
 */
import { describe, expect, it } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders, autoCleanup, mockFetch, FULL_SETTINGS, type MockRoute } from './helpers';
import { InboxPage } from '../src/pages/InboxPage';
import { parseHash } from '../src/router';
import {
  exampleChapterFileName,
  starterSetSites,
  ONBOARDING_STARTER_SITE_IDS,
} from '../src/components/onboarding/example-filename';
import { parseOnboardingStep } from '../src/components/onboarding/OnboardingFlow';

autoCleanup();

const STARTER_A = ONBOARDING_STARTER_SITE_IDS[0] ?? ''; // KLManga stand-in
const STARTER_B = ONBOARDING_STARTER_SITE_IDS[1] ?? '';

function moduleFixture(overrides: Partial<Record<string, unknown>> & { id: string }): Record<string, unknown> {
  return {
    name: `Site ${overrides.id.slice(0, 4)}`,
    rootURL: 'https://example.org',
    category: 'English',
    accountSupport: false,
    file: `modules/${overrides.id}.lua`,
    enabled: true,
    proxy: null,
    catalogInstalled: false,
    preferred: false,
    availability: { status: 'unknown', checkedAt: null, reason: null },
    options: [],
    capabilities: {
      requires_subprocess: false,
      requires_browser: false,
      bypass_python_gated: false,
      requires_imagepuzzle: false,
      requires_mangafoxwatermark: false,
      events: [],
      known_broken_flags: [],
      live_scrape_fallback: false,
    },
    ...overrides,
  };
}

function emptyFeed(): MockRoute {
  return {
    method: 'GET',
    match: (url): boolean => url.pathname === '/api/inbox',
    respond: (): { body: object } => ({ body: { view: 'new', newCount: 0, entries: [] } }),
  };
}

function modulesRoute(modules: object[]): MockRoute {
  return {
    method: 'GET',
    match: (url): boolean => url.pathname === '/api/modules',
    respond: (): { body: object } => ({ body: { modules, count: modules.length } }),
  };
}

function settingsRoute(onboardingCompleted: boolean, extra: Partial<Record<string, unknown>> = {}): MockRoute {
  return {
    method: 'GET',
    match: (url): boolean => url.pathname === '/api/settings',
    respond: (): { body: object } => ({
      body: { ...FULL_SETTINGS, onboarding: { completed: onboardingCompleted }, ...extra },
    }),
  };
}

const COMPLETE_ROUTE: MockRoute = {
  method: 'PUT',
  match: (url): boolean => url.pathname === '/api/settings/onboarding',
  respond: (): { body: object } => ({ body: { ...FULL_SETTINGS, onboarding: { completed: true } } }),
};

function renderPage(hash: string, fetchImpl: typeof fetch): ReturnType<typeof renderWithProviders> {
  return renderWithProviders(<InboxPage route={parseHash(hash)} />, { fetch: fetchImpl, hash });
}

// ── pure helpers ──────────────────────────────────────────────────────

describe('exampleChapterFileName (the frozen convention, rendered)', (): void => {
  it('renders numbering + chapter + format for the frozen default template', (): void => {
    expect(exampleChapterFileName('%NUMBERING% %CHAPTER%', 'cbz')).toBe('0004 Ch.002.2.cbz');
  });

  it('tracks the settings-served template and format', (): void => {
    expect(exampleChapterFileName('%MANGA% %NUMBERING% %CHAPTER%', 'zip')).toBe(
      '%MANGA% 0004 Ch.002.2.zip',
    );
    expect(exampleChapterFileName('%NUMBERING% %CHAPTER%', 'epub')).toBe('0004 Ch.002.2.epub');
  });
});

describe('starterSetSites (curated, registry-joined)', (): void => {
  it('renders only registry-present ids, in curated order', (): void => {
    const modules = [
      { id: ONBOARDING_STARTER_SITE_IDS[1] ?? '' },
      { id: 'zzz' },
      { id: ONBOARDING_STARTER_SITE_IDS[0] ?? '' },
    ];
    expect(starterSetSites(modules).map((m): string => m.id)).toEqual([
      ONBOARDING_STARTER_SITE_IDS[0],
      ONBOARDING_STARTER_SITE_IDS[1],
    ]);
  });

  it('an empty registry renders an empty starter set', (): void => {
    expect(starterSetSites([])).toEqual([]);
  });
});

describe('parseOnboardingStep', (): void => {
  it('sites is the default; invalid values fall back; files/notify pass through', (): void => {
    expect(parseOnboardingStep(undefined)).toBe('sites');
    expect(parseOnboardingStep('sites')).toBe('sites');
    expect(parseOnboardingStep('files')).toBe('files');
    expect(parseOnboardingStep('notify')).toBe('notify');
    expect(parseOnboardingStep('sideways')).toBe('sites');
  });
});

// ── flag gating ───────────────────────────────────────────────────────

describe('InboxPage — the first-run card is flag-gated', (): void => {
  it('renders on the EMPTY inbox while the flag is incomplete', async (): Promise<void> => {
    const { fetch } = mockFetch([emptyFeed(), modulesRoute([]), settingsRoute(false)]);
    renderPage('#/inbox', fetch);

    expect(await screen.findByTestId('onboarding-card')).toBeInTheDocument();
    expect(screen.getByTestId('onboarding-card-title')).toHaveTextContent('Choose your sites');
    expect(screen.getByTestId('inbox-empty')).toBeInTheDocument();
  });

  it('never renders once the flag is completed', async (): Promise<void> => {
    const { fetch } = mockFetch([emptyFeed(), modulesRoute([]), settingsRoute(true)]);
    renderPage('#/inbox', fetch);

    expect(await screen.findByTestId('inbox-empty')).toBeInTheDocument();
    expect(screen.queryByTestId('onboarding-card')).toBeNull();
  });

  it('never renders when the settings query fails (graceful, never a gate)', async (): Promise<void> => {
    const failing: MockRoute = {
      method: 'GET',
      match: (url): boolean => url.pathname === '/api/settings',
      respond: (): { status: number; body: object } => ({
        status: 500,
        body: { error: { code: 'internal_error', message: 'boom' } },
      }),
    };
    const { fetch } = mockFetch([emptyFeed(), modulesRoute([]), failing]);
    renderPage('#/inbox', fetch);

    expect(await screen.findByTestId('inbox-empty')).toBeInTheDocument();
    expect(screen.queryByTestId('onboarding-card')).toBeNull();
  });

  it('never renders on the archive view or a non-empty feed', async (): Promise<void> => {
    const archiveFeed: MockRoute = {
      method: 'GET',
      match: (url): boolean => url.pathname === '/api/inbox' && url.searchParams.get('view') === 'archive',
      respond: (): { body: object } => ({ body: { view: 'archive', newCount: 0, entries: [] } }),
    };
    const { fetch } = mockFetch([archiveFeed, modulesRoute([]), settingsRoute(false)]);
    renderPage('#/inbox?view=archive', fetch);

    expect(await screen.findByText('Nothing in the archive.')).toBeInTheDocument();
    expect(screen.queryByTestId('onboarding-card')).toBeNull();
  });

  it('Skip dismisses via the one-way flag write', async (): Promise<void> => {
    const mock = mockFetch([emptyFeed(), modulesRoute([]), settingsRoute(false), COMPLETE_ROUTE]);
    renderPage('#/inbox', mock.fetch);

    await screen.findByTestId('onboarding-card');
    await userEvent.click(screen.getByTestId('onboarding-card-skip'));

    await waitFor((): void => {
      const call = mock.requests.find(
        (c): boolean => c.method === 'PUT' && c.path.includes('/api/settings/onboarding'),
      );
      expect(call).toBeDefined();
    });
    const call = mock.requests.find(
      (c): boolean => c.method === 'PUT' && c.path.includes('/api/settings/onboarding'),
    )!;
    expect(call.body).toEqual({ completed: true });
  });

  it('Open lands the flow at ?welcome=1&step=sites (URL truth)', async (): Promise<void> => {
    const { fetch } = mockFetch([emptyFeed(), modulesRoute([]), settingsRoute(false)]);
    renderPage('#/inbox', fetch);

    await screen.findByTestId('onboarding-card');
    await userEvent.click(screen.getByTestId('onboarding-card-open'));

    await waitFor((): void => {
      expect(globalThis.location.hash).toBe('#/inbox?welcome=1&step=sites');
    });
  });
});

// ── the flow ──────────────────────────────────────────────────────────

describe('OnboardingFlow — steps, URL truth, skips', (): void => {
  it('renders the sites step by default and the step links are shareable hashes', async (): Promise<void> => {
    const { fetch } = mockFetch([emptyFeed(), modulesRoute([]), settingsRoute(false)]);
    renderPage('#/inbox?welcome=1', fetch);

    expect(await screen.findByTestId('onboarding-flow')).toBeInTheDocument();
    expect(screen.getByTestId('onboarding-step-sites')).toBeInTheDocument();
    expect(screen.getByTestId('onboarding-step-link-files')).toHaveAttribute(
      'href',
      '#/inbox?welcome=1&step=files',
    );
    expect(screen.getByTestId('onboarding-step-link-notify')).toHaveAttribute(
      'href',
      '#/inbox?welcome=1&step=notify',
    );
    expect(screen.getByTestId('onboarding-step-link-sites')).toHaveAttribute(
      'aria-current',
      'step',
    );
    // The feed's own tabs are suspended while the flow owns the page.
    expect(screen.queryByTestId('inbox-tab-new')).toBeNull();
  });

  it('an invalid ?step= falls back to sites', async (): Promise<void> => {
    const { fetch } = mockFetch([emptyFeed(), modulesRoute([]), settingsRoute(false)]);
    renderPage('#/inbox?welcome=1&step=sideways', fetch);

    expect(await screen.findByTestId('onboarding-step-sites')).toBeInTheDocument();
  });

  it('the close X returns the feed WITHOUT completing (a hint, never a gate)', async (): Promise<void> => {
    const { fetch } = mockFetch([emptyFeed(), modulesRoute([]), settingsRoute(false)]);
    renderPage('#/inbox?welcome=1&step=notify', fetch);

    await screen.findByTestId('onboarding-flow');
    await userEvent.click(screen.getByTestId('onboarding-flow-close'));

    await waitFor((): void => {
      expect(globalThis.location.hash).toBe('#/inbox');
    });
  });
});

describe('OnboardingFlow — step 1 renders the SHARED row + row-level install (R3/I3/R4, R6)', (): void => {
  const DEAD_STARTER = STARTER_A;
  const modules = [
    moduleFixture({ id: DEAD_STARTER, name: 'Dead Starter', availability: { status: 'unreachable', checkedAt: '2026-11-01T00:00:00Z', reason: 'connect timeout' } }),
    moduleFixture({ id: STARTER_B, name: 'Live Starter', catalogInstalled: true }),
    moduleFixture({ id: 'c'.repeat(32), name: 'Other Site' }),
    // A mirror of Other Site (same name, different id) — the picker's
    // R3 name-dedupe collapses the two to ONE row.
    moduleFixture({ id: 'd'.repeat(32), name: 'Other Site' }),
  ];

  it('renders the registry-joined starter set through the SHARED SiteRow and DIMS the known-dead site (never disables)', async (): Promise<void> => {
    const { fetch } = mockFetch([emptyFeed(), modulesRoute(modules), settingsRoute(false)]);
    renderPage('#/inbox?welcome=1&step=sites', fetch);

    const list = await screen.findByTestId('onboarding-starter-list');
    expect(list).toHaveTextContent('Dead Starter');
    expect(list).toHaveTextContent('Live Starter');
    expect(screen.queryByTestId(`onboarding-site-${'c'.repeat(32)}`)).toBeNull();
    const deadRow = screen.getByTestId(`onboarding-site-${DEAD_STARTER}`);
    // The dimming lives on the shared SiteRow's own row div.
    const deadSiteRow = deadRow.querySelector('.site-row');
    expect(deadSiteRow).not.toBeNull();
    expect(deadSiteRow as Element).toHaveAttribute('data-unavailable', 'true');
    // I3: the row IS the shared SiteRow — same catalog-state chip as
    // every site list, and the row-level install action (R4).
    expect(screen.getAllByTestId(`install-catalog-${DEAD_STARTER}`).length).toBeGreaterThan(0);
    expect(deadRow.querySelector('.site-row')).not.toBeNull();
  });

  it('the row-level Install action appears ONLY where the catalog is missing (R4)', async (): Promise<void> => {
    const { fetch } = mockFetch([emptyFeed(), modulesRoute(modules), settingsRoute(false)]);
    renderPage('#/inbox?welcome=1&step=sites', fetch);

    await screen.findByTestId('onboarding-starter-list');
    // The installed starter carries NO install action.
    expect(screen.queryByTestId(`install-catalog-${STARTER_B}`)).toBeNull();
    // The catalog-less starter does.
    expect(screen.getByTestId(`install-catalog-${DEAD_STARTER}`)).toBeEnabled();
  });

  it('search narrows the registry, name-deduped (the searchable installer)', async (): Promise<void> => {
    const { fetch } = mockFetch([emptyFeed(), modulesRoute(modules), settingsRoute(false)]);
    renderPage('#/inbox?welcome=1&step=sites', fetch);

    await screen.findByTestId('onboarding-starter-list');
    await userEvent.type(screen.getByTestId('onboarding-site-search'), 'other');
    const results = await screen.findByTestId('onboarding-search-list');
    expect(results).toHaveTextContent('Other Site');
    expect(results).not.toHaveTextContent('Dead Starter');
    expect(results).not.toHaveTextContent('Live Starter');
    // R3: the mirror pair collapses to ONE row with the ×N annotation.
    expect(results.querySelectorAll('[data-testid^="onboarding-site-"]').length).toBe(1);
    expect(results).toHaveTextContent('×2');
  });

  it('the row-level Install provisions the MISSING catalog through the shared machinery (the R6 one install action)', async (): Promise<void> => {
    const provisionRoute: MockRoute = {
      method: 'POST',
      match: (url): boolean => /^\/api\/sync\/catalog\/[^/]+$/.test(url.pathname),
      respond: (url): { body: object } => ({
        body: { result: { state: 'updated', id: url.pathname.split('/').at(-1) ?? '', dbSha: '01', bytes: 1 } },
      }),
    };
    const mock = mockFetch([
      emptyFeed(),
      modulesRoute(modules),
      settingsRoute(false),
      provisionRoute,
    ]);
    renderPage('#/inbox?welcome=1&step=sites', mock.fetch);

    await screen.findByTestId('onboarding-starter-list');
    await userEvent.click(screen.getByTestId(`install-catalog-${DEAD_STARTER}`));

    await waitFor((): void => {
      expect(
        mock.requests.some(
          (c): boolean => c.method === 'POST' && c.path.includes(`/api/sync/catalog/${DEAD_STARTER}`),
        ),
      ).toBe(true);
    });
    // The row stays on the flow — the install settled through the
    // shared toast machinery; no batch, no own progress UI.
  });

  it('the preferred-sites star is the step’s allowlist seam (the picker’s one-decision add)', async (): Promise<void> => {
    const preferredRoute: MockRoute = {
      method: 'PUT',
      match: (url): boolean => url.pathname === '/api/preferred-sites',
      respond: (_url, body): { body: object } => ({ body: (body as object) ?? { sites: [] } }),
    };
    const mock = mockFetch([
      emptyFeed(),
      modulesRoute(modules),
      settingsRoute(false),
      preferredRoute,
    ]);
    renderPage('#/inbox?welcome=1&step=sites', mock.fetch);

    await screen.findByTestId('onboarding-starter-list');
    await userEvent.click(screen.getByTestId(`prefer-toggle-${DEAD_STARTER}`));

    await waitFor((): void => {
      const call = mock.requests.find(
        (c): boolean => c.method === 'PUT' && c.path.includes('/api/preferred-sites'),
      );
      expect(call).toBeDefined();
    });
    const allow = mock.requests.find(
      (c): boolean => c.method === 'PUT' && c.path.includes('/api/preferred-sites'),
    )!;
    expect(allow.body).toEqual({ sites: [DEAD_STARTER] });
  });

  it('a no-catalog verdict on the row install is honest and never fatal — the flow stays usable', async (): Promise<void> => {
    const noCatalog: MockRoute = {
      method: 'POST',
      match: (url): boolean => /^\/api\/sync\/catalog\/[^/]+$/.test(url.pathname),
      respond: (): { body: object; status: number } => ({
        // The server's wire (story 27): no-catalog is a 404 envelope
        // carrying the outcome in details.result.
        status: 404,
        body: {
          error: {
            code: 'not_found',
            message: 'catalog sync of x failed: no-catalog: FMD2-DB has no catalog archive for this site (HTTP 404)',
            details: {
              reason: 'no_catalog',
              result: {
                state: 'failed',
                id: 'x',
                error: 'no-catalog: FMD2-DB has no catalog archive for this site (HTTP 404)',
              },
            },
          },
        },
      }),
    };
    const mock = mockFetch([emptyFeed(), modulesRoute(modules), settingsRoute(false), noCatalog]);
    renderPage('#/inbox?welcome=1&step=sites', mock.fetch);

    await screen.findByTestId('onboarding-starter-list');
    await userEvent.click(screen.getByTestId(`install-catalog-${DEAD_STARTER}`));

    // The install settled (failed/no-catalog) — the flow is still
    // fully usable: Continue advances.
    await userEvent.click(screen.getByTestId('onboarding-install-continue'));
    await waitFor((): void => {
      expect(globalThis.location.hash).toBe('#/inbox?welcome=1&step=files');
    });
  });

  it('the FMD2 import escape hatch links the Settings import card', async (): Promise<void> => {
    const { fetch } = mockFetch([emptyFeed(), modulesRoute(modules), settingsRoute(false)]);
    renderPage('#/inbox?welcome=1&step=sites', fetch);

    expect(await screen.findByTestId('onboarding-import-escape')).toHaveAttribute(
      'href',
      '#/settings?section=import',
    );
  });

  it('Continue advances without touching catalogs or the allowlist (installs are row-level, never batched)', async (): Promise<void> => {
    const mock = mockFetch([emptyFeed(), modulesRoute(modules), settingsRoute(false)]);
    renderPage('#/inbox?welcome=1&step=sites', mock.fetch);

    await screen.findByTestId('onboarding-starter-list');
    await userEvent.click(screen.getByTestId('onboarding-install-continue'));

    await waitFor((): void => {
      expect(globalThis.location.hash).toBe('#/inbox?welcome=1&step=files');
    });
    expect(
      mock.requests.some((c): boolean => c.method === 'POST' && c.path.includes('/api/sync/catalog/')),
    ).toBe(false);
    expect(
      mock.requests.some((c): boolean => c.method === 'PUT' && c.path.includes('/api/preferred-sites')),
    ).toBe(false);
  });
});

describe('OnboardingFlow — step 2 is display-only', (): void => {
  it('renders the deployment-level library root, the cbz default, the example filename, the cadence pointer', async (): Promise<void> => {
    const { fetch } = mockFetch([emptyFeed(), modulesRoute([]), settingsRoute(false)]);
    renderPage('#/inbox?welcome=1&step=files', fetch);

    expect(await screen.findByTestId('onboarding-step-files')).toBeInTheDocument();
    // D-33: the folder in words + the docker path, no placeholder variable as the answer
    expect(screen.getByTestId('onboarding-library-root')).toHaveTextContent(
      /library folder of the app.s data directory — \/app\/data\/library\/<series>\/ in the docker image/,
    );
    expect(screen.getByTestId('onboarding-step-files')).not.toHaveTextContent(/frozen convention|sane default/);
    // the cadence is the configured one (FULL_SETTINGS: 60 min + at startup)
    await waitFor((): void => {
      expect(screen.getByTestId('onboarding-step-files')).toHaveTextContent('New-chapter checks run every 1 hour and at startup.');
    });
    expect(screen.getByTestId('onboarding-format-default')).toHaveTextContent('CBZ');
    expect(screen.getByTestId('onboarding-example-filename')).toHaveTextContent('0004 Ch.002.2.cbz');
    expect(screen.getByTestId('onboarding-cadence-link')).toHaveAttribute(
      'href',
      '#/settings?section=favorites',
    );
    expect(screen.getByTestId('onboarding-cadence-link')).toHaveTextContent('Settings → Favorites');
  });

  it('tracks the settings-served format and template', async (): Promise<void> => {
    const { fetch } = mockFetch([
      emptyFeed(),
      modulesRoute([]),
      settingsRoute(false, {
        output: { ...FULL_SETTINGS.output, format: 'zip', chapterNameTemplate: '%CHAPTER% (%NUMBERING%)' },
      }),
    ]);
    renderPage('#/inbox?welcome=1&step=files', fetch);

    await waitFor((): void => {
      expect(screen.getByTestId('onboarding-example-filename')).toHaveTextContent(
        'Ch.002.2 (0004).zip',
      );
    });
  });

  it('Continue advances to notify', async (): Promise<void> => {
    const { fetch } = mockFetch([emptyFeed(), modulesRoute([]), settingsRoute(false)]);
    renderPage('#/inbox?welcome=1&step=files', fetch);

    await screen.findByTestId('onboarding-step-files');
    await userEvent.click(screen.getByTestId('onboarding-files-continue'));

    await waitFor((): void => {
      expect(globalThis.location.hash).toBe('#/inbox?welcome=1&step=notify');
    });
  });
});

describe('OnboardingFlow — step 3 embeds the webhook surface; finish sets the flag', (): void => {
  it('seeds from settings, saves the FULL group (current events carried), test-sends', async (): Promise<void> => {
    // STATEFUL settings mock (the real server's shape): the PUT
    // persists, the follow-up GET serves the persisted webhook — the
    // test-send button gates on the SAVED url.
    let savedWebhook: Record<string, unknown> = {
      url: '',
      secretSet: false,
      secretState: 'unset',
      events: { chapterDownloaded: true, favoritesDigest: false, failureDigest: true, chapterNew: true, jobFailed: true, health: true },
    };
    const settingsStateful: MockRoute = {
      method: 'GET',
      match: (url): boolean => url.pathname === '/api/settings',
      respond: (): { body: object } => ({
        body: { ...FULL_SETTINGS, onboarding: { completed: false }, webhook: savedWebhook },
      }),
    };
    const webhookPut: MockRoute = {
      method: 'PUT',
      match: (url): boolean => url.pathname === '/api/settings/webhook',
      respond: (_url, body): { body: object } => {
        // The real server's write-only projection: never echo the secret.
        const { secret, ...rest } = body as Record<string, unknown>;
        savedWebhook = {
          ...rest,
          secretSet: typeof secret === 'string' ? secret !== '' : savedWebhook['secretSet'] === true,
        };
        return { body: { ...FULL_SETTINGS, onboarding: { completed: false }, webhook: savedWebhook } };
      },
    };
    const testSend: MockRoute = {
      method: 'POST',
      match: (url): boolean => url.pathname === '/api/settings/webhook/test',
      respond: (): { body: object } => ({ body: { delivered: true, attempts: 1 } }),
    };
    const mock = mockFetch([
      emptyFeed(),
      modulesRoute([]),
      settingsStateful,
      webhookPut,
      testSend,
    ]);
    renderPage('#/inbox?welcome=1&step=notify', mock.fetch);

    const urlInput = screen.getByTestId('onboarding-webhook-url');
    // The inputs hold disabled until the settings snapshot lands —
    // wait for the seed before typing.
    await waitFor((): void => {
      expect(urlInput).toBeEnabled();
    });
    expect(urlInput).toHaveValue('');
    await userEvent.type(urlInput, 'https://receiver.example/hook');
    await userEvent.type(screen.getByTestId('onboarding-webhook-secret'), 's3cret');
    await userEvent.click(screen.getByTestId('onboarding-webhook-save'));

    await waitFor((): void => {
      const call = mock.requests.find(
        (c): boolean => c.method === 'PUT' && c.path.includes('/api/settings/webhook'),
      );
      expect(call).toBeDefined();
    });
    const call = mock.requests.find(
      (c): boolean => c.method === 'PUT' && c.path.includes('/api/settings/webhook'),
    )!;
    // The operator's muted class survives the flow's save.
    expect(call.body).toEqual({
      url: 'https://receiver.example/hook',
      secret: 's3cret',
      events: { chapterDownloaded: true, favoritesDigest: false, failureDigest: true, chapterNew: true, jobFailed: true, health: true },
    });

    // Test-send unlocks once the SAVED url is non-empty.
    await userEvent.click(screen.getByTestId('onboarding-webhook-test'));
    await waitFor((): void => {
      expect(
        mock.requests.some(
          (c): boolean => c.method === 'POST' && c.path.includes('/api/settings/webhook/test'),
        ),
      ).toBe(true);
    });
  });

  it('Finish sets the completion flag and lands focused on the Browse paste box', async (): Promise<void> => {
    const mock = mockFetch([emptyFeed(), modulesRoute([]), settingsRoute(false), COMPLETE_ROUTE]);
    renderPage('#/inbox?welcome=1&step=notify', mock.fetch);

    await screen.findByTestId('onboarding-step-notify');
    await userEvent.click(screen.getByTestId('onboarding-finish'));

    await waitFor((): void => {
      const call = mock.requests.find(
        (c): boolean => c.method === 'PUT' && c.path.includes('/api/settings/onboarding'),
      );
      expect(call).toBeDefined();
    });
    expect(mock.requests.find(
      (c): boolean => c.method === 'PUT' && c.path.includes('/api/settings/onboarding'),
    )!.body).toEqual({ completed: true });
    await waitFor((): void => {
      expect(globalThis.location.hash).toBe('#/browse');
    });
  });

  it('Skip — finish without notifications completes too (skip = finish)', async (): Promise<void> => {
    const mock = mockFetch([emptyFeed(), modulesRoute([]), settingsRoute(false), COMPLETE_ROUTE]);
    renderPage('#/inbox?welcome=1&step=notify', mock.fetch);

    await screen.findByTestId('onboarding-step-notify');
    await userEvent.click(screen.getByTestId('onboarding-skip-notify'));

    await waitFor((): void => {
      expect(
        mock.requests.some(
          (c): boolean => c.method === 'PUT' && c.path.includes('/api/settings/onboarding'),
        ),
      ).toBe(true);
    });
  });
});

describe('SettingsPage — onboarding re-entry', (): void => {
  it('Run setup opens the flow from Settings regardless of the flag', async (): Promise<void> => {
    const { SettingsPage } = await import('../src/pages/SettingsPage');
    // A non-empty registry — the page's main view (the empty-registry
    // bootstrap state has no header actions).
    const { fetch } = mockFetch([
      modulesRoute([moduleFixture({ id: STARTER_B, name: 'Live Starter' })]),
      settingsRoute(true),
    ]);
    renderWithProviders(<SettingsPage />, { fetch });

    await screen.findByTestId('settings-run-setup');
    await userEvent.click(screen.getByTestId('settings-run-setup'));

    await waitFor((): void => {
      expect(globalThis.location.hash).toBe('#/inbox?welcome=1&step=sites');
    });
  });
});

describe('SettingsPage — the webhook settings form’s permanent home [tsk-weathered-marsh-generates]', (): void => {
  it('renders the Webhook section + nav chip on the page (reachable OUTSIDE the flow)', async (): Promise<void> => {
    const { SettingsPage } = await import('../src/pages/SettingsPage');
    const { fetch } = mockFetch([
      modulesRoute([moduleFixture({ id: STARTER_B, name: 'Live Starter' })]),
      settingsRoute(true),
    ]);
    renderWithProviders(<SettingsPage />, { fetch });

    // A visible section chip (the flow's step 3 is a SUBSET of this
    // surface, not its only home)…
    await screen.findByTestId('settings-section-link-webhook');
    expect(screen.getByTestId('settings-section-link-webhook')).toHaveTextContent('Webhook');
    // …the section renders the SHARED form (surface=settings) with its
    // own heading, and the deep-link anchor exists.
    expect(screen.getByTestId('settings-webhook-form')).toBeVisible();
    expect(screen.getByRole('heading', { name: 'Webhook' })).toBeVisible();
    expect(globalThis.document.getElementById('settings-section-webhook')).not.toBeNull();
  });

  it('saves the FULL group from the Settings home (current events carried — the same PUT as the flow)', async (): Promise<void> => {
    const { SettingsPage } = await import('../src/pages/SettingsPage');
    // The flow's step-3 stateful shape, reused for the home: the PUT
    // persists, the follow-up GET serves it.
    let savedWebhook: Record<string, unknown> = {
      url: 'https://existing.example/hook',
      secretSet: false,
      secretState: 'unset',
      events: { chapterDownloaded: true, favoritesDigest: false, failureDigest: true, chapterNew: true, jobFailed: true, health: true },
    };
    const settingsStateful: MockRoute = {
      method: 'GET',
      match: (url): boolean => url.pathname === '/api/settings',
      respond: (): { body: object } => ({
        body: { ...FULL_SETTINGS, onboarding: { completed: true }, webhook: savedWebhook },
      }),
    };
    const webhookPut: MockRoute = {
      method: 'PUT',
      match: (url): boolean => url.pathname === '/api/settings/webhook',
      respond: (_url, body): { body: object } => {
        // The real server's write-only projection: never echo the secret.
        const { secret, ...rest } = body as Record<string, unknown>;
        savedWebhook = {
          ...rest,
          secretSet: typeof secret === 'string' ? secret !== '' : savedWebhook['secretSet'] === true,
        };
        return { body: { ...FULL_SETTINGS, onboarding: { completed: true }, webhook: savedWebhook } };
      },
    };
    const mock = mockFetch([
      modulesRoute([moduleFixture({ id: STARTER_B, name: 'Live Starter' })]),
      settingsStateful,
      webhookPut,
    ]);
    renderWithProviders(<SettingsPage />, { fetch: mock.fetch });

    // Seeded from the snapshot: the existing url, save unlocked by a
    // dirty edit (secret added).
    const secretInput = await screen.findByTestId('settings-webhook-secret');
    await waitFor((): void => {
      expect(secretInput).toBeEnabled();
    });
    expect(screen.getByTestId('settings-webhook-url')).toHaveValue('https://existing.example/hook');
    await userEvent.type(secretInput, 's3cret');
    await userEvent.click(screen.getByTestId('settings-webhook-save'));

    const call = mock.requests.find(
      (c): boolean => c.method === 'PUT' && c.path.includes('/api/settings/webhook'),
    );
    expect(call).toBeDefined();
    // The operator's muted class survives a save from the HOME too.
    expect(call?.body).toEqual({
      url: 'https://existing.example/hook',
      secret: 's3cret',
      events: { chapterDownloaded: true, favoritesDigest: false, failureDigest: true, chapterNew: true, jobFailed: true, health: true },
    });
  });
});
