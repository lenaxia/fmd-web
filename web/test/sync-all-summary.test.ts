/**
 * "Sync all catalogs" toast copy (story 27, PR #11 review): a partial
 * failure is a 502 whose message leads with the count — the toast keeps
 * it instead of a bare "Catalog sync failed".
 */
import { describe, expect, it } from 'vitest';
import { syncAllFailureSummary } from '../src/api/hooks';
import { ApiError } from '../src/api/errors';

describe('syncAllFailureSummary', (): void => {
  it('keeps the server\'s failed-of-total count', (): void => {
    const error = new ApiError(
      '2 of 5 catalog(s) failed to sync — aaa: fetch failed; bbb: HTTP 503',
      'upstream_error',
      502,
    );
    expect(syncAllFailureSummary(error)).toBe('Catalog sync: 2 of 5 catalog(s) failed to sync');
  });

  it('falls back to the generic copy for any other failure', (): void => {
    expect(syncAllFailureSummary(new ApiError('server unreachable', 'server_unreachable', 0))).toBe('Catalog sync failed');
    expect(syncAllFailureSummary(new Error('x'))).toBe('Catalog sync failed');
  });
});
