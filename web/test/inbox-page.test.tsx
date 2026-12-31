// @vitest-environment jsdom

/**
 * Inbox page (D1 §2 INBOX — tsk-acidic-oxbow-waits): the Home
 * feed's UI contract —
 *
 * - the NEW view renders the unacknowledged arrivals mobile-first:
 *   cover thumb, title, chapter label, site badge (the /api/modules
 *   name join) per row, plus the Caught-up bulk action;
 * - the per-row Seen button fires POST /api/inbox/ack with EXACTLY
 *   that chapter's key;
 * - Caught up fires POST /api/inbox/caught-up;
 * - the ARCHIVE view renders acknowledged entries (no ack buttons);
 * - ?view= is URL-as-truth: the view comes from the route query and
 *   the tabs target ?view=new|archive hashes;
 * - the healthy empty state celebrates being caught up.
 */
import { describe, expect, it } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders, autoCleanup, mockFetch, type MockRoute } from './helpers';
import { InboxPage } from '../src/pages/InboxPage';
import { parseHash } from '../src/router';
import snapshot from '../../server/src/api/openapi.snapshot.json';

/** The REAL wire limit: POST /api/inbox/ack chapterKeys maxItems from the committed OpenAPI snapshot. */
const ACK_MAX_ITEMS: number = (
  snapshot as unknown as {
    paths: Record<string, { post: { requestBody: { content: Record<string, { schema: { properties: { chapterKeys: { maxItems: number } } } }> } } }>;
  }
).paths['/api/inbox/ack']!.post.requestBody.content['application/json']!.schema.properties.chapterKeys.maxItems;

autoCleanup();

const NOW = new Date().toISOString();

const MODULE_ID = 'a'.repeat(32);

function entry(overrides: Partial<{
  chapterKey: string;
  chapterLink: string;
  chapterLabel: string;
  mangaTitle: string;
  mangaKey: string;
  mangaUrl: string;
  moduleId: string;
  seenAt: string | null;
}>): Record<string, unknown> {
  return {
    chapterKey: 'key-1',
    moduleId: MODULE_ID,
    mangaKey: 'manga-key-1',
    mangaUrl: 'https://site.example/manga/x',
    mangaTitle: 'Fixture Manga',
    coverLink: 'https://cdn.example/cover.jpg',
    chapterLink: 'https://site.example/ch/1',
    chapterLabel: 'Ch. 1',
    detectedAt: NOW,
    seenAt: null,
    ...overrides,
  };
}

function feedRoute(view: string, body: object): MockRoute {
  return {
    method: 'GET',
    match: (url): boolean => url.pathname === '/api/inbox' && (url.searchParams.get('view') ?? 'new') === view,
    respond: (): { body: object } => ({ body }),
  };
}

function modulesRoute(): MockRoute {
  return {
    method: 'GET',
    match: (url): boolean => url.pathname === '/api/modules',
    respond: (): { body: object } => ({
      body: { modules: [{ id: MODULE_ID, name: 'ExampleScan' }] },
    }),
  };
}

const NEW_FEED: object = {
  view: 'new',
  newCount: 2,
  entries: [
    entry({ chapterKey: 'key-1', chapterLink: 'https://site.example/ch/1', chapterLabel: 'Ch. 1' }),
    entry({
      chapterKey: 'key-2',
      chapterLink: 'https://site.example/ch/2',
      chapterLabel: 'Ch. 2',
      mangaTitle: 'Second Series',
      mangaKey: 'manga-key-2',
      moduleId: 'b'.repeat(32),
    }),
  ],
};

const ARCHIVE_FEED: object = {
  view: 'archive',
  newCount: 0,
  entries: [entry({ chapterKey: 'key-1', seenAt: NOW })],
};

/** The mock fetch ALWAYS rides the providers (the helpers' contract). */
function renderPage(hash: string, fetchImpl: typeof fetch): ReturnType<typeof renderWithProviders> {
  return renderWithProviders(<InboxPage route={parseHash(hash)} />, { fetch: fetchImpl });
}

describe('InboxPage — the new feed', () => {
  it('renders arrivals with cover, title, chapter label and site badge (mobile-first rows)', async () => {
    const { fetch } = mockFetch([feedRoute('new', NEW_FEED), modulesRoute()]);
    renderPage('#/inbox', fetch);

    expect(await screen.findByTestId('inbox-feed')).toBeInTheDocument();
    expect(screen.getByTestId('inbox-group-cover-manga-key-1')).toBeInTheDocument();
    expect(screen.getByTestId('inbox-group-title-manga-key-1')).toHaveTextContent('Fixture Manga');
    expect(screen.getByTestId('inbox-chapter-key-1')).toHaveTextContent('Ch. 1');
    expect(screen.getByText('ExampleScan')).toBeInTheDocument();
    expect(screen.getByTestId('inbox-tab-new-count')).toHaveTextContent('2');
    expect(screen.getByTestId('inbox-caught-up')).toBeEnabled();
  });

  it('the healthy empty state celebrates being caught up', async () => {
    const { fetch } = mockFetch([feedRoute('new', { view: 'new', newCount: 0, entries: [] }), modulesRoute()]);
    renderPage('#/inbox?view=new', fetch);

    expect(await screen.findByTestId('inbox-empty')).toBeInTheDocument();
    expect(screen.getByText("You're all caught up.")).toBeInTheDocument();
    // 1.0 battery MA-11: the empty state's heading follows the page h1 (it was an h3)
    expect(screen.getByRole('heading', { level: 2, name: "You're all caught up." })).toBeInTheDocument();
    expect(screen.queryByTestId('inbox-feed')).toBeNull();
    // R7 (tsk-remote-papaya-folds): the celebration names W4's exit as
    // an ACTION — Browse when you want something new.
    const browse = screen.getByRole('link', { name: /browse for something new/i });
    expect(browse).toHaveAttribute('href', '#/browse');
  });

  it('the per-row Seen button acknowledges EXACTLY that chapter', async () => {
    const ackRoute: MockRoute = {
      method: 'POST',
      match: (url): boolean => url.pathname === '/api/inbox/ack',
      respond: (): { body: object } => ({ body: { acknowledged: 1 } }),
    };
    const mock = mockFetch([feedRoute('new', NEW_FEED), modulesRoute(), ackRoute]);
    renderPage('#/inbox', mock.fetch);

    await screen.findByTestId('inbox-feed');
    await userEvent.click(screen.getByTestId('inbox-ack-key-2'));

    await waitFor((): void => {
      const call = mock.requests.find((c) => c.method === 'POST' && c.path.includes('/api/inbox/ack'));
      expect(call).toBeDefined();
    });
    const call = mock.requests.find((c) => c.method === 'POST' && c.path.includes('/api/inbox/ack'))!;
    expect(call.body).toEqual({ chapterKeys: ['key-2'] });
  });

  it('Caught up fires POST /api/inbox/caught-up', async () => {
    const caughtUpRoute: MockRoute = {
      method: 'POST',
      match: (url): boolean => url.pathname === '/api/inbox/caught-up',
      respond: (): { body: object } => ({ body: { acknowledged: 2 } }),
    };
    const mock = mockFetch([feedRoute('new', NEW_FEED), modulesRoute(), caughtUpRoute]);
    renderPage('#/inbox', mock.fetch);

    await screen.findByTestId('inbox-feed');
    await userEvent.click(screen.getByTestId('inbox-caught-up'));

    await waitFor((): void => {
      expect(
        mock.requests.some((c) => c.method === 'POST' && c.path.includes('/api/inbox/caught-up')),
      ).toBe(true);
    });
  });
});

describe('InboxPage — the archive view (?view= URL-as-truth)', () => {
  it('renders acknowledged entries without ack buttons, from the ?view=archive route', async () => {
    const mock = mockFetch([feedRoute('archive', ARCHIVE_FEED), modulesRoute()]);
    renderPage('#/inbox?view=archive', mock.fetch);

    expect(await screen.findByTestId('inbox-feed')).toBeInTheDocument();
    expect(screen.getByTestId('inbox-group-title-manga-key-1')).toHaveTextContent('Fixture Manga');
    expect(screen.queryByTestId('inbox-ack-key-1')).toBeNull();
    expect(screen.queryByTestId('inbox-group-ack-manga-key-1')).toBeNull();
    expect(screen.queryByTestId('inbox-caught-up')).toBeNull();
    // URL-as-truth: the feed call carried view=archive — never the new view
    expect(mock.requests.some((c) => c.path.includes('/api/inbox?view=archive'))).toBe(true);
    expect(mock.requests.some((c) => c.path.includes('/api/inbox?view=new'))).toBe(false);
  });

  it('the view tabs target the ?view= hashes (shareable URL truth)', async () => {
    const { fetch } = mockFetch([feedRoute('new', NEW_FEED), modulesRoute()]);
    renderPage('#/inbox', fetch);

    await screen.findByTestId('inbox-feed');
    expect(screen.getByTestId('inbox-tab-new')).toHaveAttribute('href', '#/inbox');
    expect(screen.getByTestId('inbox-tab-archive')).toHaveAttribute('href', '#/inbox?view=archive');
    expect(screen.getByTestId('inbox-tab-archive')).not.toHaveAttribute('aria-current', 'page');
    expect(screen.getByTestId('inbox-tab-new')).toHaveAttribute('aria-current', 'page');
  });

  it('an unknown ?view= value renders the NEW feed (the default view)', async () => {
    const { fetch } = mockFetch([feedRoute('new', NEW_FEED), modulesRoute()]);
    renderPage('#/inbox?view=sideways', fetch);

    expect(await screen.findByTestId('inbox-feed')).toBeInTheDocument();
    expect(screen.getByTestId('inbox-tab-new')).toHaveAttribute('aria-current', 'page');
  });

  it('the archive empty state explains itself', async () => {
    const { fetch } = mockFetch([feedRoute('archive', { view: 'archive', newCount: 0, entries: [] }), modulesRoute()]);
    renderPage('#/inbox?view=archive', fetch);

    expect(await screen.findByText('Nothing in the archive.')).toBeInTheDocument();
  });
});

describe('InboxPage — L-07: a big batch is grouped by series, newest first, and virtualized', () => {
  // The server order (detection DESC, arrival sequence DESC): newest first.
  const BIG = 999;
  function bigFeed(): object {
    const rows: Record<string, unknown>[] = [];
    for (let n = 1203; n > 1203 - BIG; n -= 1) {
      rows.push(
        entry({
          chapterKey: `op-${String(n)}`,
          chapterLink: `https://site.example/op/chapter-${String(n)}`,
          chapterLabel: `Chapter ${String(n)}`,
          mangaTitle: 'One Piece',
          mangaKey: 'one-piece',
          mangaUrl: 'https://site.example/manga/one-piece',
        }),
      );
    }
    rows.splice(
      3,
      0,
      entry({ chapterKey: 'other-1', chapterLink: 'https://site.example/other/1', chapterLabel: 'Ch. 1', mangaTitle: 'Other', mangaKey: 'other' }),
    );
    return { view: 'new', newCount: rows.length, entries: rows };
  }

  it('one header per series with its count; a long series shows its newest rows first and collapses the rest', async () => {
    const { fetch } = mockFetch([feedRoute('new', bigFeed()), modulesRoute()]);
    renderPage('#/inbox', fetch);
    const feed = await screen.findByTestId('inbox-feed');
    expect(screen.getByTestId('inbox-group-title-one-piece')).toHaveTextContent('One Piece');
    expect(screen.getByTestId('inbox-group-count-one-piece')).toHaveTextContent(`${String(BIG)} new`);
    expect(screen.getByTestId('inbox-group-count-other')).toHaveTextContent('1 new');
    // every One Piece row sits under ONE header, the interleaved series is its own group
    const labels = [...feed.querySelectorAll('[data-testid^="inbox-chapter-"]')].map((node) => node.textContent);
    expect(labels).toEqual(['Chapter 1203', 'Chapter 1202', 'Chapter 1201', 'Chapter 1200', 'Chapter 1199', 'Ch. 1']);
    expect(feed.querySelectorAll('li').length).toBeLessThan(20);
    expect(screen.getByTestId('inbox-group-more-one-piece')).toHaveTextContent(`Show all ${String(BIG)}`);
  });

  it('expanding a 999-row series virtualizes the list (the DOM holds a window, not every row)', async () => {
    const { fetch } = mockFetch([feedRoute('new', bigFeed()), modulesRoute()]);
    const view = renderPage('#/inbox', fetch);
    await screen.findByTestId('inbox-feed');
    await userEvent.click(screen.getByTestId('inbox-group-more-one-piece'));
    await waitFor((): void => {
      expect(view.container.querySelector('[data-virtualized="true"]')).not.toBeNull();
    });
    expect(screen.queryByTestId('inbox-group-more-one-piece')).toBeNull();
    expect(screen.getByTestId('inbox-feed').querySelectorAll('li').length).toBeLessThan(200);
  });

  it('Download all sends ONE batch of the series, oldest first; Seen all acknowledges exactly the series', async () => {
    const routes: MockRoute[] = [
      feedRoute('new', bigFeed()),
      modulesRoute(),
      {
        method: 'POST',
        match: (url): boolean => url.pathname === '/api/jobs/download/batch',
        respond: (): { status: number; body: object } => ({ status: 201, body: { jobs: [], replayed: false } }),
      },
      {
        method: 'POST',
        match: (url): boolean => url.pathname === '/api/inbox/ack',
        respond: (_url, body): { body: object } => ({ body: { acknowledged: (body as { chapterKeys: string[] }).chapterKeys.length } }),
      },
    ];
    const mock = mockFetch(routes);
    renderPage('#/inbox', mock.fetch);
    await screen.findByTestId('inbox-feed');
    await userEvent.click(screen.getByRole('button', { name: `Download all ${String(BIG)} chapters of One Piece` }));
    await waitFor((): void => {
      expect(mock.requests.some((c) => c.path === '/api/jobs/download/batch')).toBe(true);
    });
    const batch = mock.requests.find((c) => c.path === '/api/jobs/download/batch')!.body as {
      chapters: string[];
      mangaTitle: string;
      idempotencyKey: string;
    };
    expect(batch.chapters).toHaveLength(BIG);
    expect(batch.chapters[0]).toBe(`https://site.example/op/chapter-${String(1203 - BIG + 1)}`);
    expect(batch.chapters.at(-1)).toBe('https://site.example/op/chapter-1203');
    expect(batch.mangaTitle).toBe('One Piece');
    expect(batch.idempotencyKey).toMatch(/^inbox-download:/);

    await userEvent.click(screen.getByTestId('inbox-group-ack-other'));
    await waitFor((): void => {
      expect(mock.requests.some((c) => c.path === '/api/inbox/ack')).toBe(true);
    });
    expect(mock.requests.find((c) => c.path === '/api/inbox/ack')!.body).toEqual({ chapterKeys: ['other-1'] });
  });

  it('Seen all on a series larger than the wire limit (999 > maxItems) acks every chapter, in chunks the server accepts', async () => {
    expect(ACK_MAX_ITEMS).toBe(500);
    const bodies: string[][] = [];
    const routes: MockRoute[] = [
      feedRoute('new', bigFeed()),
      modulesRoute(),
      {
        method: 'POST',
        match: (url): boolean => url.pathname === '/api/inbox/ack',
        respond: (_url, body): { status?: number; body: object } => {
          const keys = (body as { chapterKeys: string[] }).chapterKeys;
          if (keys.length > ACK_MAX_ITEMS) {
            return { status: 400, body: { error: { code: 'bad_request', message: `chapterKeys: at most ${String(ACK_MAX_ITEMS)}` } } };
          }
          bodies.push(keys);
          return { body: { acknowledged: keys.length } };
        },
      },
    ];
    const mock = mockFetch(routes);
    renderPage('#/inbox', mock.fetch);
    await screen.findByTestId('inbox-feed');
    await userEvent.click(screen.getByTestId('inbox-group-ack-one-piece'));
    await waitFor((): void => {
      expect(bodies.flat()).toHaveLength(BIG);
    });
    expect(bodies.every((keys) => keys.length <= ACK_MAX_ITEMS)).toBe(true);
    expect(new Set(bodies.flat()).size).toBe(BIG);
    expect(mock.requests.filter((c) => c.path === '/api/inbox/ack')).toHaveLength(2);
  });
});
