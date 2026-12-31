import { describe, expect, it } from 'vitest';
import {
  MODULE_OPTION_MIGRATIONS_SETTING,
  UPGRADE_MODULE_OPTION_MIGRATIONS,
  applyModuleOptionMigrations,
  type ModuleOptionMigrationDeps,
} from '../../src/runtime/module-option-migrations.js';
import { FIRST_RUN_MODULE_OPTIONS } from '../../src/runtime/catalog-defaults.js';

/**
 * Story 73: the one-time module-option migration (pure seam). The
 * end-to-end upgrade path (app.db across boots) is in
 * first-run-module-options.test.ts.
 */

function harness(
  options: Record<string, Record<string, boolean | string | number>> = {},
  settings: Record<string, string> = {},
): { deps: ModuleOptionMigrationDeps; options: typeof options; settings: typeof settings; logs: string[] } {
  const logs: string[] = [];
  return {
    options,
    settings,
    logs,
    deps: {
      storedOptions: (id) => options[id] ?? {},
      storeOption: (id, option, value): void => {
        options[id] = { ...(options[id] ?? {}), [option]: value };
      },
      getSetting: (key) => settings[key],
      setSetting: (key, value): void => {
        settings[key] = value;
      },
      log: (m): void => {
        logs.push(m);
      },
    },
  };
}

const KATANA = '29826228ef9e4d1bad17f4c22e8d9951';

describe('module-option migrations', (): void => {
  it('every upgrade migration writes the same value a fresh data dir is seeded with', (): void => {
    for (const m of UPGRADE_MODULE_OPTION_MIGRATIONS) {
      expect(FIRST_RUN_MODULE_OPTIONS[m.moduleId]?.[m.option]).toBe(m.value);
    }
  });

  it('an untouched default is migrated once and recorded; the other options of the module stay', (): void => {
    const h = harness({ [KATANA]: { other: 'x' } });
    expect(applyModuleOptionMigrations(h.deps)).toEqual(['mangakatana-svrpref-server2']);
    expect(h.options[KATANA]).toEqual({ other: 'x', svrpref: 1 });
    expect(h.settings[MODULE_OPTION_MIGRATIONS_SETTING]).toBe('["mangakatana-svrpref-server2"]');
    expect(h.logs.join('\n')).toContain('was the untouched module default');

    // recorded: a later user value (or none) is never revisited
    delete h.options[KATANA];
    expect(applyModuleOptionMigrations(h.deps)).toEqual([]);
    expect(h.options[KATANA]).toBeUndefined();
  });

  it('a stored value of any kind is kept, and the migration is still recorded', (): void => {
    const h = harness({ [KATANA]: { svrpref: 0 } });
    expect(applyModuleOptionMigrations(h.deps)).toEqual([]);
    expect(h.options[KATANA]).toEqual({ svrpref: 0 });
    expect(h.settings[MODULE_OPTION_MIGRATIONS_SETTING]).toBe('["mangakatana-svrpref-server2"]');
    // story 75 (PR #54 review optional 1): a kept 0 may only be the default
    // that Save wrote with another option, so the log says how to switch
    expect(h.logs).toEqual([
      'settings: migration mangakatana-svrpref-server2 — module 29826228ef9e4d1bad17f4c22e8d9951 option svrpref ' +
        "already stored (0); kept — Server 1 answers 403 to image requests: set it to \"Server 2\" (stored as 1) in the module's settings if downloads fail",
    ]);
  });

  it('a stored value equal to the migrated one is kept without the hint (story 75)', (): void => {
    const h = harness({ [KATANA]: { svrpref: 1 } });
    expect(applyModuleOptionMigrations(h.deps)).toEqual([]);
    expect(h.logs).toEqual([
      'settings: migration mangakatana-svrpref-server2 — module 29826228ef9e4d1bad17f4c22e8d9951 option svrpref already stored (1); kept',
    ]);
  });

  it('an unreadable record re-applies only where no value is stored (never overwrites)', (): void => {
    const h = harness({ [KATANA]: { svrpref: 2 } }, { [MODULE_OPTION_MIGRATIONS_SETTING]: '{not json' });
    expect(applyModuleOptionMigrations(h.deps)).toEqual([]);
    expect(h.options[KATANA]).toEqual({ svrpref: 2 });
    expect(h.settings[MODULE_OPTION_MIGRATIONS_SETTING]).toBe('["mangakatana-svrpref-server2"]');
  });

  it('nothing pending writes nothing', (): void => {
    const h = harness({}, { [MODULE_OPTION_MIGRATIONS_SETTING]: '["mangakatana-svrpref-server2"]' });
    const before = { ...h.settings };
    expect(applyModuleOptionMigrations(h.deps)).toEqual([]);
    expect(h.settings).toEqual(before);
    expect(h.options).toEqual({});
  });
});
