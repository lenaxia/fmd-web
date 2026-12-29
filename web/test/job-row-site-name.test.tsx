// @vitest-environment jsdom
/**
 * [error-mapping] ux-mobile-a11y F08: a Downloads row enqueued without
 * a manga title rendered the raw 32-hex module id as its title. The
 * server now joins the registry display name (`siteName`) onto every
 * job row; the row falls back to it, and to a plain 'Uninstalled site'
 * when the module is gone — never the id.
 */
import { describe, expect, it } from 'vitest';
import { render } from '@testing-library/react';
import { JobRow } from '../src/components/downloads/JobRow';
import type { JobT } from '../src/api/hooks';
import { autoCleanup } from './helpers';

autoCleanup();

const HEX_ID = '29826228ef9e4d1bad17f4c22e8d9951';
const NOW = '2026-12-27T00:00:00.000Z';

function row(job: Partial<JobT>): ReturnType<typeof render> {
  const full: JobT = {
    id: '1',
    type: 'download',
    moduleId: HEX_ID,
    payload: { chapterName: 'Chapter 1' },
    state: 'failed',
    priority: 0,
    error: 'GetPageNumber produced no pages',
    failureKind: 'net',
    createdAt: NOW,
    updatedAt: NOW,
    ...job,
  };
  return render(
    <JobRow
      job={full}
      actionPending={false}
      deletePending={false}
      onAction={(): void => undefined}
      onDelete={(): void => undefined}
      onViewInfo={(): void => undefined}
    />,
  );
}

describe('JobRow title fallback', (): void => {
  it('a title-less row shows the site display name, never the module id', (): void => {
    const { container } = row({ siteName: 'MangaKatana' });
    expect(container.querySelector('.job-title')).toHaveTextContent('MangaKatana · Chapter 1');
    expect(container.textContent).not.toContain(HEX_ID);
  });

  it('an uninstalled module (no siteName) reads "Uninstalled site", never the module id', (): void => {
    const { container } = row({});
    expect(container.querySelector('.job-title')).toHaveTextContent('Uninstalled site · Chapter 1');
    expect(container.textContent).not.toContain(HEX_ID);
  });

  it('a job with no names at all (the API cookbook shape) shows its chapter link', (): void => {
    const { container } = row({ siteName: 'MangaKakalot', payload: { chapterLink: '/manga/x/chapter-1' } });
    expect(container.querySelector('.job-title')).toHaveTextContent('MangaKakalot · /manga/x/chapter-1');
  });
});
