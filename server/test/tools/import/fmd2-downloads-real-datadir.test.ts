// @vitest-environment node
/**
 * `fmd2-import fmd2-downloads` on a data dir as a real server leaves it
 * (story 57 review R5): an installed lua tree under `<data>/lua`, an
 * app.db written by `buildRuntime`, and NO `module_state` rows (the
 * server keeps its registry in memory and re-sweeps the tree per boot).
 * The CLI must find the sites the way the server does, import the real
 * FMD2 export's history (a favorite's series and one never followed,
 * absolute links) and a host-relative row, and the app must read every
 * one back through POST /api/info.
 */
import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import Database from 'better-sqlite3';
import type { NormalizedInfo } from '@fmd/contract';
import { runImport, parseArgs } from '../../../tools/import/fmd2-import.js';
import { SCRIPTED_MODULE_ID, bootScriptedRuntime, pageHooks, type ScriptedBoot } from '../../runtime/scripted-runtime.js';

const REAL_LEDGER = path.join(import.meta.dirname, '..', '..', 'import', 'fmd2-real', 'userdata', 'downloadedchapters.db');
const ROOT = 'https://scripted.example';

async function info(_moduleId: string, url: string): Promise<NormalizedInfo> {
  return {
    title: 'x',
    altTitles: '',
    authors: '',
    artists: '',
    genres: '',
    status: '1',
    summary: '',
    coverLink: '',
    url,
    link: url,
    chapterLinks: [],
    chapterNames: [],
    numChapter: 0,
  };
}

describe('fmd2-downloads on a real-shaped data dir (no module_state rows)', (): void => {
  let dataDir = '';
  let boot: ScriptedBoot | undefined;

  afterEach(async (): Promise<void> => {
    await boot?.dispose();
    boot = undefined;
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  it('imports the favorite\'s and the unfollowed series\' history and a host-relative row; /api/info reads them', async (): Promise<void> => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmd2-cli-datadir-'));
    // The installed lua tree (the server's sync writes <data>/lua/modules).
    fs.mkdirSync(path.join(dataDir, 'lua', 'modules'), { recursive: true });
    fs.writeFileSync(
      path.join(dataDir, 'lua', 'modules', 'ScriptedSite.lua'),
      [
        'function Init()',
        '  local m = NewWebsiteModule()',
        `  m.ID = '${SCRIPTED_MODULE_ID}'`,
        "  m.Name = 'ScriptedSite'",
        `  m.RootURL = '${ROOT}'`,
        "  m.Category = 'Manga'",
        'end',
        '',
      ].join('\n'),
    );
    // A server ran on this data dir and stopped: app.db exists.
    boot = await bootScriptedRuntime(async () => pageHooks(ROOT), { dataDir });
    await boot.dispose();
    boot = undefined;
    const appDb = path.join(dataDir, 'app.db');
    const probe = new Database(appDb, { readonly: true });
    try {
      const table = probe.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='module_state'").get();
      const rows = table === undefined ? 0 : (probe.prepare('SELECT COUNT(*) AS n FROM module_state').get() as { n: number }).n;
      expect(rows).toBe(0);
    } finally {
      probe.close();
    }

    // 1. The committed real FMD2 export (absolute links, CRLF lists).
    const real = await runImport(parseArgs(['fmd2-downloads', REAL_LEDGER, '--db', appDb]));
    expect(real).toMatchObject({ total: 2, imported: 2, skipped: [] });

    // 2. A host-relative row, as most FMD2 modules store their links.
    const relative = path.join(dataDir, 'relative.db');
    const src = new Database(relative);
    src.exec('CREATE TABLE "downloadedchapters" ("id" VARCHAR(3000) NOT NULL PRIMARY KEY, "chapters" TEXT)');
    src.prepare('INSERT INTO "downloadedchapters" ("id", "chapters") VALUES (?, ?)').run(
      `${SCRIPTED_MODULE_ID}/manga/three`,
      '/manga/three/c1\r\n/manga/three/c2\r\n',
    );
    src.close();
    const rel = await runImport(parseArgs(['fmd2-downloads', relative, '--db', appDb]));
    expect(rel).toMatchObject({ total: 1, imported: 1, skipped: [] });

    // The server boots again and its manga pages mark the history.
    boot = await bootScriptedRuntime(async () => pageHooks(ROOT), { dataDir, info });
    const downloaded = async (url: string): Promise<string[]> =>
      (
        await boot!.runtime.app.inject({ method: 'POST', url: '/api/info', payload: { moduleId: SCRIPTED_MODULE_ID, url } })
      ).json().downloaded as string[];
    expect([...(await downloaded(`${ROOT}/manga/alpha-quest`))].sort()).toEqual(['/manga/alpha-quest/ch/1', '/manga/alpha-quest/ch/2']);
    expect(await downloaded(`${ROOT}/manga/gamma-story`)).toEqual(['/manga/gamma-story/ch/1']);
    expect([...(await downloaded(`${ROOT}/manga/three`))].sort()).toEqual(['/manga/three/c1', '/manga/three/c2']);
  });
});
