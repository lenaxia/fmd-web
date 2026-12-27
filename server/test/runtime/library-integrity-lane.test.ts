/**
 * [library-integrity] The download lane end to end (REAL queue, packers,
 * library store and lane handler over the loopback fixture site; only
 * the module hooks are scripted — the validator's lane.mts harness):
 *
 *   - validated F2 + NEW-1: two series of ONE site whose titles used to
 *     collapse to the same folder ("Is It Wrong to Try to Pick Up Girls
 *     in a Dungeon?" and its Sword Oratoria spin-off) and whose chapter
 *     links end alike get two folders AND two work dirs — the second
 *     series fetches its own images (it used to make zero requests and
 *     be packed from the first one's cache);
 *   - validated NEW-2: a finished chapter leaves no work dir behind,
 *     while a failed one keeps its resume markers;
 *   - validated F1: two sites' "Naruto" downloaded in parallel slots
 *     keep both files and both ledger rows.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import Database from 'better-sqlite3';
import { FixtureMangaSite } from '../jobs/download/fixture-site.js';
import { WsHub } from '../../src/api/ws/hub.js';
import { ActiveDownloadRegistry, downloadLane } from '../../src/runtime/download-lane.js';
import { SqliteLibraryStore } from '../../src/jobs/library/store.js';
import { chapterWorkDir, finalizeStagingRoot, workStagingRoot } from '../../src/jobs/library/staging.js';
import { readZipEntry, walkZipCentralDirectory } from '../../src/jobs/packers/index.js';
import type { ChapterModuleHooks, TaskWriter } from '../../src/jobs/download/types.js';
import type { ModuleDownloadHooks } from '../../src/engine/facade.js';
import { mkTmpDir, openHarness, rmDir } from '../jobs/helpers.js';

const MODULE_A = 'a'.repeat(32);
const MODULE_B = 'b'.repeat(32);
const PAGES = 2;

interface Series {
  readonly moduleId: string;
  readonly title: string;
  readonly mangaUrl: string;
  readonly chapterLink: string;
  /** First image tag (`/img/p<tag>`) — distinct bytes per series. */
  readonly tag: number;
}

describe('download lane — library layout integrity', (): void => {
  let site: FixtureMangaSite;
  let base = '';
  let dir = '';
  let queue: ReturnType<typeof openHarness>['queue'];
  let db: InstanceType<typeof Database>;
  let library: SqliteLibraryStore;

  beforeEach(async (): Promise<void> => {
    site = new FixtureMangaSite({ minImageMs: 5 });
    base = await site.start();
    dir = mkTmpDir('lane-integrity-');
    queue = openHarness(dir).queue;
    db = new Database(path.join(dir, 'lib.db'));
    library = new SqliteLibraryStore({
      db,
      libraryRoot: path.join(dir, 'library'),
      stagingRoot: finalizeStagingRoot(dir),
    });
  });

  afterEach(async (): Promise<void> => {
    await site.stop();
    db.close();
    queue.close();
    rmDir(dir);
  });

  /** One lane (parallel-capable) whose hooks serve each series its own image tags. */
  function lane(series: readonly Series[], missing = false): ReturnType<typeof downloadLane> {
    const tags = new Map(series.map((s): [string, number] => [s.chapterLink, s.tag]));
    const hooks = (): ChapterModuleHooks =>
      ({
        getPageNumber: async (task: TaskWriter, url: string): Promise<boolean> => {
          const tag = tags.get(url) ?? 0;
          task.pageNumber = PAGES;
          for (let i = 0; i < PAGES; i += 1) {
            task.pageLinks[i] = missing ? `${base}/img/missing${String(i)}` : `${base}/img/p${String(tag + i)}`;
          }
          return true;
        },
        getImageURL: async (): Promise<boolean> => true,
        dispose: async (): Promise<void> => undefined,
      }) as unknown as ChapterModuleHooks;
    return downloadLane({
      queue,
      wsHub: new WsHub(),
      library,
      dataDir: dir,
      engine: { modules: (): readonly unknown[] => [{ id: MODULE_A, name: 'SiteA' }, { id: MODULE_B, name: 'SiteB' }] } as never,
      createHooks: async (): Promise<ModuleDownloadHooks> => hooks() as ModuleDownloadHooks,
      active: new ActiveDownloadRegistry(),
      log: (): void => undefined,
      parallelChapters: 2,
    });
  }

  async function run(handler: ReturnType<typeof downloadLane>['handler'], s: Series): Promise<{ type: string }> {
    const { job } = queue.enqueue({
      type: 'download',
      moduleId: s.moduleId,
      mangaUrl: s.mangaUrl,
      mangaTitle: s.title,
      chapterLink: s.chapterLink,
      chapterName: 'Chapter 1',
      chapterPosition: 1,
    } as never);
    return (await handler(job as never, { setProgress: (): void => undefined } as never)) as { type: string };
  }

  async function imageEntries(archive: string): Promise<Buffer[]> {
    const walk = await walkZipCentralDirectory(archive);
    const names = walk.entries.map((e) => e.name).filter((n) => n !== 'ComicInfo.xml');
    return Promise.all(names.map((n) => readZipEntry(archive, n)));
  }

  it('F2 + NEW-1 (default settings, one site, sequential): distinct folders, distinct work dirs, each series packs ITS OWN images', async (): Promise<void> => {
    const danmachi: Series = {
      moduleId: MODULE_A,
      title: 'Is It Wrong to Try to Pick Up Girls in a Dungeon?',
      mangaUrl: `${base}/danmachi/`,
      chapterLink: `${base}/danmachi/chapter-1`,
      tag: 30,
    };
    const oratoria: Series = {
      moduleId: MODULE_A,
      title: 'Is It Wrong to Try to Pick Up Girls in a Dungeon? On the Side: Sword Oratoria',
      mangaUrl: `${base}/sword-oratoria/`,
      chapterLink: `${base}/sword-oratoria/chapter-1`,
      tag: 40,
    };
    const { handler } = lane([danmachi, oratoria]);
    expect((await run(handler, danmachi)).type).toBe('done');
    expect((await run(handler, oratoria)).type).toBe('done');

    // the second series made its OWN image requests
    expect(site.pathsFor('/img/').sort()).toEqual(['/img/p30', '/img/p31', '/img/p40', '/img/p41']);
    const rows = library.allLibraryLedgerRows();
    expect(rows).toHaveLength(2);
    const byUrl = new Map(rows.map((r) => [r.mangaUrl, r]));
    const first = byUrl.get(danmachi.mangaUrl);
    const second = byUrl.get(oratoria.mangaUrl);
    expect(first?.manga).toBe('Is It Wrong to Try to Pick Up Girls in a Dungeon');
    expect(second?.manga).toBe('Is It Wrong to Try to Pick Up Girls in a Dungeon On the Side Sword Oratoria');
    // archives hold different bytes (series 2 is NOT series 1's images)
    const a = await imageEntries(first?.path ?? '');
    const b = await imageEntries(second?.path ?? '');
    expect(a).toHaveLength(PAGES);
    expect(b).toHaveLength(PAGES);
    expect(Buffer.concat(a).equals(Buffer.concat(b))).toBe(false);
    const xml = (await readZipEntry(second?.path ?? '', 'ComicInfo.xml')).toString('utf8');
    expect(xml).toContain('<Series>Is It Wrong to Try to Pick Up Girls in a Dungeon On the Side Sword Oratoria</Series>');

    // NEW-2: no work dir survives a finished chapter, nothing legacy is created
    expect(fs.readdirSync(workStagingRoot(dir))).toEqual([]);
    expect(fs.existsSync(path.join(dir, 'downloads'))).toBe(false);
    // the library holds no dotfiles or staging residue
    const all = fs.readdirSync(path.join(dir, 'library'), { recursive: true }) as string[];
    expect(all.filter((p) => p.split(path.sep).some((seg) => seg.startsWith('.')))).toEqual([]);
  });

  it('NEW-2: a failed chapter KEEPS its work dir (resume markers) — only completion removes it', async (): Promise<void> => {
    const s: Series = {
      moduleId: MODULE_A,
      title: 'Naruto',
      mangaUrl: `${base}/naruto/`,
      chapterLink: `${base}/naruto/chapter-1`,
      tag: 50,
    };
    const outcome = await run(lane([s], true).handler, s);
    expect(outcome.type).not.toBe('done');
    const workDir = chapterWorkDir(dir, s.moduleId, s.mangaUrl, s.chapterLink);
    expect(fs.existsSync(path.join(workDir, 'markers.json'))).toBe(true);
    expect(library.allLibraryLedgerRows()).toHaveLength(0);
  });

  it('F1 (parallelChapters=2): two sites\' "Naruto" in parallel slots keep both files and both ledger rows', async (): Promise<void> => {
    const fromA: Series = {
      moduleId: MODULE_A,
      title: 'Naruto',
      mangaUrl: `${base}/a/naruto/`,
      chapterLink: `${base}/a/naruto/chapter-1`,
      tag: 10,
    };
    const fromB: Series = {
      moduleId: MODULE_B,
      title: 'Naruto',
      mangaUrl: `${base}/b/naruto/`,
      chapterLink: `${base}/b/naruto/chapter-1`,
      tag: 20,
    };
    const { handler } = lane([fromA, fromB]);
    const outcomes = await Promise.all([run(handler, fromA), run(handler, fromB)]);
    expect(outcomes.map((o) => o.type)).toEqual(['done', 'done']);
    const rows = library.allLibraryLedgerRows();
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map((r) => r.path)).size).toBe(2);
    // whichever slot resolved first keeps the clean name; the other is suffixed
    const clean = rows.find((r) => r.manga === 'Naruto');
    const other = rows.find((r) => r.manga !== 'Naruto');
    expect(clean).toBeDefined();
    expect(other?.manga).toBe(`Naruto [${other?.moduleId ?? ''}]`);
    for (const row of rows) {
      expect(fs.existsSync(row.path)).toBe(true);
    }
  });
});
