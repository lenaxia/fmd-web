import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { DEFAULT_BOOTSTRAP_CATALOGS } from '../../src/runtime/catalog-defaults.js';

/**
 * SFW starter set (story 29, owner decision in ROADMAP-1.0: "SFW
 * starter sites, adult catalogs opt-in"). Offline: every default
 * bootstrap catalog ID is looked up in the PINNED FMD2 tree (the
 * module's own `m.ID` / `m.Category` lines — FMD2's category is the
 * content rating FMD2 itself groups by) and must not be an adult
 * category. The web onboarding mirror must list exactly the same IDs.
 */

const testDir = dirname(fileURLToPath(import.meta.url));

function findFmd2ModulesDir(): string {
  const fromEnv = process.env['FMD2_LUA_DIR'];
  if (fromEnv !== undefined && existsSync(join(fromEnv, 'modules'))) {
    return join(fromEnv, 'modules');
  }
  let dir = testDir;
  for (;;) {
    const candidate = join(dir, 'FMD2', 'lua', 'modules');
    if (existsSync(candidate)) {
      return candidate;
    }
    const parent = dirname(dir);
    if (parent === dir) {
      throw new Error('FMD2 lua/modules dir not found (set FMD2_LUA_DIR)');
    }
    dir = parent;
  }
}

/** FMD2 Category values that mark an adult catalog (module-facets.ts isAdultCategory). */
const ADULT_CATEGORIES: ReadonlySet<string> = new Set(['h-sites', 'adult', 'hentai']);

interface ModuleFacts {
  readonly name: string;
  readonly category: string;
}

/** id → (name, category) for every single-module FMD2 file declaring that id. */
function moduleFactsById(modulesDir: string): ReadonlyMap<string, ModuleFacts> {
  const out = new Map<string, ModuleFacts>();
  for (const file of readdirSync(modulesDir)) {
    if (!file.endsWith('.lua')) {
      continue;
    }
    const source = readFileSync(join(modulesDir, file), 'utf8');
    const id = /\bm\.ID\s*=\s*'([0-9a-f]{32})'/.exec(source)?.[1];
    const category = /\bm\.Category\s*=\s*'([^']*)'/.exec(source)?.[1];
    const name = /\bm\.Name\s*=\s*'([^']*)'/.exec(source)?.[1];
    if (id !== undefined && category !== undefined && name !== undefined) {
      out.set(id, { name, category });
    }
  }
  return out;
}

describe('default bootstrap catalogs are SFW (story 29)', (): void => {
  const facts = moduleFactsById(findFmd2ModulesDir());

  it('the adult detector bites on the pinned tree (Hentai2Read — the old starter — is adult)', (): void => {
    const hentai2read = facts.get('053da85062184626a0a1ff6d57c3c955');
    expect(hentai2read?.name).toBe('Hentai2Read');
    expect(ADULT_CATEGORIES.has((hentai2read?.category ?? '').toLowerCase())).toBe(true);
  });

  it('every default id is a registered FMD2 module with a non-adult category', (): void => {
    expect(DEFAULT_BOOTSTRAP_CATALOGS.length).toBeGreaterThanOrEqual(3);
    for (const id of DEFAULT_BOOTSTRAP_CATALOGS) {
      const module = facts.get(id);
      expect(module, `${id} is not a module of the pinned FMD2 tree`).toBeDefined();
      expect(
        ADULT_CATEGORIES.has((module?.category ?? '').toLowerCase()),
        `${module?.name ?? id} is an adult catalog (${module?.category ?? '?'}) — starters are SFW; adult catalogs are opt-in from the registry`,
      ).toBe(false);
    }
  });

  it('the web onboarding starter list mirrors the server defaults exactly', (): void => {
    const webSource = readFileSync(
      join(testDir, '..', '..', '..', 'web', 'src', 'components', 'onboarding', 'example-filename.ts'),
      'utf8',
    );
    const block = /ONBOARDING_STARTER_SITE_IDS[^=]*=\s*\[([\s\S]*?)\];/.exec(webSource)?.[1] ?? '';
    const webIds = [...block.matchAll(/'([0-9a-f]{32})'/g)].map((m): string => m[1] ?? '');
    expect(webIds).toEqual([...DEFAULT_BOOTSTRAP_CATALOGS]);
  });
});
