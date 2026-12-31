/**
 * One-time module-option migrations for data dirs that bootstrapped
 * BEFORE a first-run seed existed (catalog-defaults.ts
 * FIRST_RUN_MODULE_OPTIONS). Each migration stores the seed value as a
 * user setting when — and only when — the user never stored a value for
 * that option: the settings store holds only values the Settings editor
 * (or a seed) wrote, so a missing key means the module default is in
 * effect untouched. A stored value, whatever it is, is the user's and
 * is kept. Each migration runs once per data dir (its id is recorded in
 * app_settings `MIGRATIONS_SETTING`), so a later change by the user is
 * never revisited.
 *
 * FMD2 has no equivalent: modules.json saves EVERY option value, the
 * untouched defaults included (WebsiteModules.pas:656-665), so FMD2
 * cannot tell a default from a choice and a fix lands as a module edit.
 * Here the module stays the pinned FMD2 file; the migration writes the
 * same user setting a fresh data dir is seeded with.
 */

/** app_settings key: JSON array of the migration ids already applied. */
export const MODULE_OPTION_MIGRATIONS_SETTING = 'modules.option-migrations';

export interface ModuleOptionMigration {
  readonly id: string;
  readonly moduleId: string;
  readonly option: string;
  readonly value: boolean | string | number;
  /** What the Settings editor shows for `value` (a combobox stores the item index). */
  readonly valueLabel?: string;
  readonly why: string;
}

/**
 * MangaKatana `svrpref` = 1 (Server 2): data dirs from 0.5.x predate the
 * 0.6.0 first-run seed and still read the module default Server 1, whose
 * CDN (i1.mangakatana.com) answers 403 without a Referer — every
 * download fails. FMD2 sends no Referer (uDownloadsManager.pas:369-381)
 * and MangaKatana.lua:35/95-97 has no image hook, so Server 2 is the
 * working choice for both.
 */
export const UPGRADE_MODULE_OPTION_MIGRATIONS: readonly ModuleOptionMigration[] = [
  {
    id: 'mangakatana-svrpref-server2',
    moduleId: '29826228ef9e4d1bad17f4c22e8d9951',
    option: 'svrpref',
    value: 1,
    valueLabel: 'Server 2',
    why: 'Server 1 answers 403 to image requests',
  },
];

export interface ModuleOptionMigrationDeps {
  readonly storedOptions: (moduleId: string) => Readonly<Record<string, boolean | string | number>>;
  readonly storeOption: (moduleId: string, option: string, value: boolean | string | number) => void;
  readonly getSetting: (key: string) => string | undefined;
  readonly setSetting: (key: string, value: string) => void;
  readonly log: (message: string) => void;
}

function appliedIds(raw: string | undefined): string[] {
  if (raw === undefined) {
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

/** The value as the log names it: the editor's label beside the stored
 * index (1.0 battery OP-06 — "set it to 1" read as Server 1). */
function shown(migration: ModuleOptionMigration): string {
  const raw = JSON.stringify(migration.value);
  return migration.valueLabel === undefined ? raw : `"${migration.valueLabel}" (stored as ${raw})`;
}

/**
 * A FIRST run is seeded with every migration's value (catalog-defaults.ts
 * FIRST_RUN_MODULE_OPTIONS), so it records them as applied: the next
 * boot must not "migrate" the seed (v1.0.0-rc1 audit GAP 2 — the second
 * boot of a fresh 1.0 dir logged "already stored (1); kept").
 */
export function recordModuleOptionMigrationsSeeded(
  deps: Pick<ModuleOptionMigrationDeps, 'getSetting' | 'setSetting'>,
  migrations: readonly ModuleOptionMigration[] = UPGRADE_MODULE_OPTION_MIGRATIONS,
): void {
  const applied = appliedIds(deps.getSetting(MODULE_OPTION_MIGRATIONS_SETTING));
  const missing = migrations.map((m): string => m.id).filter((id): boolean => !applied.includes(id));
  if (missing.length > 0) {
    deps.setSetting(MODULE_OPTION_MIGRATIONS_SETTING, JSON.stringify([...applied, ...missing]));
  }
}

/**
 * Apply every pending migration once. Call on an existing (not
 * first-run) data dir only: a first run gets the same values from its
 * seed. Returns the ids that changed a value.
 */
export function applyModuleOptionMigrations(
  deps: ModuleOptionMigrationDeps,
  migrations: readonly ModuleOptionMigration[] = UPGRADE_MODULE_OPTION_MIGRATIONS,
): string[] {
  const applied = appliedIds(deps.getSetting(MODULE_OPTION_MIGRATIONS_SETTING));
  const changed: string[] = [];
  let recorded = false;
  for (const migration of migrations) {
    if (applied.includes(migration.id)) {
      continue;
    }
    const stored = deps.storedOptions(migration.moduleId);
    if (Object.hasOwn(stored, migration.option)) {
      // a saved value may only be the default that Save wrote alongside
      // another option: say how to switch by hand
      const kept = stored[migration.option];
      deps.log(
        `settings: migration ${migration.id} — module ${migration.moduleId} option ${migration.option} ` +
          `already stored (${JSON.stringify(kept)}); kept` +
          (kept === migration.value
            ? ''
            : ` — ${migration.why}: set it to ${shown(migration)} in the module's settings if downloads fail`),
      );
    } else {
      deps.storeOption(migration.moduleId, migration.option, migration.value);
      changed.push(migration.id);
      deps.log(
        `settings: migration ${migration.id} — module ${migration.moduleId} option ${migration.option} ` +
          `set to ${shown(migration)} (was the untouched module default; ${migration.why})`,
      );
    }
    applied.push(migration.id);
    recorded = true;
  }
  if (recorded) {
    deps.setSetting(MODULE_OPTION_MIGRATIONS_SETTING, JSON.stringify(applied));
  }
  return changed;
}
