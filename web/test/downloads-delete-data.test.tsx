// @vitest-environment jsdom
/**
 * [portable-data-dir] "Delete job + downloaded file" that removes no file
 * is never silent in the UI: the Downloads page shows the API's
 * `dataDeleted: false` with its `dataNotDeletedReason` (e.g. a row whose
 * file lies outside the current library root — the original of a copied
 * data dir — is refused, not deleted). A successful data delete shows
 * no notice.
 */
import { describe, expect, it } from 'vitest';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { DownloadsPage, dataNotDeletedMessage } from '../src/pages/DownloadsPage';
import type { JobT } from '../src/api/hooks';
import { autoCleanup, mockFetch, renderWithProviders, type MockRoute } from './helpers';
import { jobFixture } from './fixtures';

autoCleanup();

const DONE: JobT = jobFixture('1', {
  state: 'done',
  progress: { stage: 'finalize', done: 2, total: 2, libraryPath: '/old/data/library/Fixture Manga/0001 Chapter 1.cbz' },
});

function routes(deleteBody: object): { routes: MockRoute[] } {
  return {
    routes: [
      {
        method: 'GET',
        match: (url): boolean => url.pathname === '/api/jobs',
        respond: (url): { body: object } => ({ body: { jobs: url.searchParams.get('states') === null ? [DONE] : [] } }),
      },
      {
        method: 'DELETE',
        match: (url): boolean => url.pathname === '/api/jobs/1',
        respond: (): { body: object } => ({ body: { job: DONE, ...deleteBody } }),
      },
    ],
  };
}

async function deleteWithData(): Promise<void> {
  expect(await screen.findByText('Fixture Manga · Chapter 1')).toBeInTheDocument();
  await userEvent.click(screen.getByRole('button', { name: 'Actions for job 1' }));
  await userEvent.click(await screen.findByTestId('job-action-delete-data'));
  await userEvent.click(await screen.findByTestId('delete-job-confirm'));
}

describe('Downloads: Delete job + downloaded file reports a file it did not delete', (): void => {
  it('dataDeleted:false + outside_library_root → a status notice naming why', async (): Promise<void> => {
    const { fetch, requests } = mockFetch(
      routes({ dataDeleted: false, dataNotDeletedReason: 'outside_library_root' }).routes,
    );
    renderWithProviders(<DownloadsPage />, { fetch });
    await deleteWithData();
    expect(requests.some((r): boolean => r.method === 'DELETE' && r.path === '/api/jobs/1?data=true')).toBe(true);
    const notice = await screen.findByTestId('delete-data-notice');
    expect(notice).toHaveAttribute('role', 'status');
    expect(notice).toHaveTextContent('its file was NOT deleted: it is outside this library folder');
  });

  it('dataDeleted:true → no notice', async (): Promise<void> => {
    const { fetch, requests } = mockFetch(routes({ dataDeleted: true }).routes);
    renderWithProviders(<DownloadsPage />, { fetch });
    await deleteWithData();
    await screen.findByText('Fixture Manga · Chapter 1');
    expect(requests.some((r): boolean => r.method === 'DELETE')).toBe(true);
    expect(screen.queryByTestId('delete-data-notice')).toBeNull();
  });

  it('every reason has its own message', (): void => {
    expect(dataNotDeletedMessage('no_artifact')).toMatch(/no downloaded file/);
    expect(dataNotDeletedMessage('not_in_library')).toMatch(/no longer in the library/);
    expect(dataNotDeletedMessage('outside_library_root')).toMatch(/outside this library folder/);
  });
});
