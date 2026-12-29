/**
 * The readyz stage in user words (story 43 follow-up, PR #25 review):
 * a restart's `startup: catalogs…` installs no starter catalog, so it
 * must not say it is setting them up.
 */
import { describe, expect, it } from 'vitest';
import { bootstrapStageText } from '../src/components/patterns/BootstrapPending';

describe('bootstrapStageText', (): void => {
  it('a first run sets up the starter catalogs', (): void => {
    expect(bootstrapStageText('bootstrap: catalogs…')).toBe('setting up the starter catalogs');
  });

  it('a restart only checks the installed catalogs', (): void => {
    expect(bootstrapStageText('startup: catalogs…')).toBe('checking the installed catalogs');
  });

  it('the module stage: a first run fetches the sites, a restart checks the installed ones', (): void => {
    expect(bootstrapStageText('bootstrap: modules…')).toBe('fetching the list of sites');
    expect(bootstrapStageText('startup: modules…')).toBe('checking the installed sites');
  });

  it('only the stage word counts: a retry tail naming a catalog keeps the module stage', (): void => {
    expect(bootstrapStageText('bootstrap: modules… (attempt 2; last failure: catalog x failed to install)')).toBe(
      'fetching the list of sites',
    );
    expect(bootstrapStageText('bootstrap failed (attempt 1): catalog x failed — retrying in 2s')).toBe('');
    expect(bootstrapStageText('startup: registry…')).toBe('');
  });
});
