// @vitest-environment node
/**
 * Import from a REAL FMD2 export (story 57, tsk-misty-coach-rambles).
 *
 * `fmd2-real/userdata/` was written by FMD2's own data-writer units
 * (SQLiteData / FavoritesDB / DownloadsDB / DownloadedChaptersDB,
 * compiled unchanged from the pinned source with FPC 3.2.2), FPC's
 * TJSONIniFile (settings.json), TJSONStreamer (modules.json) and FMD2's
 * EncryptString over the real DCPcrypt — see fmd2-real/README.md for
 * the generator and the exact rebuild command. CRLF chapter lists,
 * '1'/'0' enabled flags, `YYYY-MM-DD HH:MM:SS.mmm` stamps, `ptHTTP`
 * enum names and DCPcrypt ciphertexts are therefore the desktop app's
 * bytes, not a hand-made approximation.
 *
 * Driven through the REAL buildRuntime assembly (scripted substrate:
 * GetInfo answers the site's current chapter list).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import type { NormalizedInfo } from '@fmd/contract';
import type { ModuleDownloadHooks } from '../../src/engine/facade.js';
import { SCRIPTED_MODULE_ID, bootScriptedRuntime, type ScriptedBoot } from '../runtime/scripted-runtime.js';

const USERDATA = path.join(import.meta.dirname, 'fmd2-real', 'userdata');
const BASE = 'https://scripted.example';
const ALPHA = `${BASE}/manga/alpha-quest`;
const BETA = `${BASE}/manga/beta-saga`;
const GONE = 'f'.repeat(32);

/** sha256 of every committed export file (fmd2-real/README.md). */
const EXPORT_SHA256: Readonly<Record<string, string>> = {
  'downloadedchapters.db': 'b3f56aeb0c23bdcd1baef8862bec1f50674e6b9f306d9b50a7ff358406afffc3',
  'downloads.db': '85add35cb64612360569880c3bec49e49182beca868649cf964c29bec8098281',
  'favorites.db': '0e8d0a0aec2ac1ee42a0b4cc7bbc8dddc263056e4710ae6f708c0faa8e276e09',
  'modules.json': '80803318936a757168bd99a1e05632a7984ba3dc884643888eaaa596df8d144f',
  'settings.json': 'defa14d6f79dea00bc631b43efa480d2f385092206ce7fcc0a67b84c4823c545',
};

/** The site now lists chapter 3 too (site order: newest first). */
async function siteInfo(_moduleId: string, url: string): Promise<NormalizedInfo> {
  const links = ['/manga/alpha-quest/ch/3', '/manga/alpha-quest/ch/2', '/manga/alpha-quest/ch/1'];
  return {
    title: 'Alpha Quest',
    altTitles: '',
    authors: '',
    artists: '',
    genres: '',
    status: '1',
    summary: '',
    coverLink: '',
    url,
    link: url,
    chapterLinks: links,
    chapterNames: ['Chapter 3: The Finale', 'Chapter 2: The Middle', 'Chapter 1: The Beginning'],
    numChapter: links.length,
  };
}

/** The download lane is not what this tests: a chapter's page list is empty. */
const parkedHooks = async (): Promise<ModuleDownloadHooks> =>
  ({
    getPageNumber: async (): Promise<boolean> => false,
    getImageURL: async (): Promise<boolean> => false,
    dispose: async (): Promise<void> => undefined,
  }) as unknown as ModuleDownloadHooks;

async function multipart(
  names: readonly string[],
): Promise<{ payload: Buffer; headers: Record<string, string> }> {
  const form = new FormData();
  for (const name of names) {
    form.append('file', new Blob([new Uint8Array(fs.readFileSync(path.join(USERDATA, name)))]), name);
  }
  const response = new Response(form);
  return {
    payload: Buffer.from(await response.arrayBuffer()),
    headers: { 'content-type': response.headers.get('content-type') ?? '' },
  };
}

const ALL_FILES = ['favorites.db', 'downloadedchapters.db', 'downloads.db', 'settings.json', 'modules.json'];
const ALL_SETTINGS = [
  'proxy',
  'performance',
  'output',
  'favorites-scheduler',
  'favorites-auto-download',
  'website-enabled',
  'website-proxy',
];

describe('FMD2 import from a real FMD2 export (FPC-built FMD2 data writers)', (): void => {
  let boot: ScriptedBoot | undefined;

  beforeEach(async (): Promise<void> => {
    delete process.env['FMD_WEB_SECRET'];
    boot = await bootScriptedRuntime(parkedHooks, { info: siteInfo });
  });

  afterEach(async (): Promise<void> => {
    await boot?.dispose();
    if (boot !== undefined) {
      fs.rmSync(boot.dataDir, { recursive: true, force: true });
    }
    boot = undefined;
  });

  async function analyze(): Promise<Record<string, unknown> & { analyzeToken: string }> {
    const res = await boot!.runtime.app.inject({ method: 'POST', url: '/api/import/fmd2/analyze', ...(await multipart(ALL_FILES)) });
    expect(res.statusCode).toBe(200);
    return res.json();
  }

  it('the committed export is the generator output (sha256 pinned)', (): void => {
    for (const [name, sha] of Object.entries(EXPORT_SHA256)) {
      expect(createHash('sha256').update(fs.readFileSync(path.join(USERDATA, name))).digest('hex'), name).toBe(sha);
    }
  });

  it('analyze: favorites, ledger, the queue file, settings and credential fields', async (): Promise<void> => {
    const preview = await analyze();
    expect(preview['files']).toEqual(['favorites.db', 'downloadedchapters.db', 'settings.json', 'modules.json']);
    expect(preview['ignored']).toEqual([
      { source: 'downloads.db', reason: 'downloads.db queue — fmd-web manages its own job queue' },
    ]);
    expect(preview['favorites']).toEqual({
      total: 3,
      importable: 2,
      bySite: [{ moduleId: SCRIPTED_MODULE_ID, siteName: 'ScriptedSite', count: 2, mapped: true }],
      unmappedSiteIds: [{ id: GONE, count: 1 }],
    });
    // alpha-quest matches its favorite; gamma-story was never followed
    // but is history all the same (FMD2's ledger is global).
    expect(preview['downloadedLedger']).toEqual({ rows: 2, matched: 1, otherSeries: 1, notImportable: [] });
    const settings = preview['settings'] as {
      mappable: { key: string; preview: string; requiresCredentials: boolean }[];
      notImportable: { source: string; reason: string }[];
    };
    expect(Object.fromEntries(settings.mappable.map((s) => [s.key, s.preview]))).toEqual({
      proxy: 'SOCKS5 10.0.0.5:1080 (with login)',
      performance: 'timeout 30s, retry 5, 3 parallel chapters, 4 threads/chapter',
      output: "format cbz, unicode replacement '_', remove manga name from chapter filenames",
      'favorites-scheduler': 'no startup check, every 90 min',
      'favorites-auto-download': 'on',
      'website-enabled': '1 enabled / 0 disabled',
      'website-proxy': 'ScriptedSite: HTTP',
    });
    expect(preview['credentials']).toEqual({
      sites: [{ moduleId: SCRIPTED_MODULE_ID, siteName: 'ScriptedSite', fields: ['username', 'password', 'cookies'] }],
      globalProxyAuth: true,
    });
    // Plaintext secrets never travel in the preview.
    const body = JSON.stringify(preview);
    for (const secret of ['proxyuser', 'pässwörd', 'reader@example.org', 'hunter2', 'session=abc123']) {
      expect(body).not.toContain(secret);
    }
  });

  it('analyze lists the modules.json fields no mapping takes instead of dropping them', async (): Promise<void> => {
    const preview = await analyze();
    const notImportable = (preview['settings'] as { notImportable: { source: string; reason: string }[] }).notImportable;
    expect(notImportable.filter((item) => item.source.startsWith('modules.json'))).toEqual([
      { source: 'modules.json ScriptedSite Settings.MaxTaskLimit', reason: 'desktop per-site connection limit outside the server surface' },
      { source: 'modules.json ScriptedSite Settings.HTTP.UserAgent', reason: 'per-site user-agent override is not a server setting' },
      {
        source: 'modules.json ScriptedSite Settings.OverrideSettings.SaveToPath',
        reason: 'desktop download path — the server manages its own library layout',
      },
    ]);
  });

  it('apply with the site login ticked and no FMD_WEB_SECRET: 200, the login is reported skipped, the rest applies', async (): Promise<void> => {
    const preview = await analyze();
    const res = await boot!.runtime.app.inject({
      method: 'POST',
      url: '/api/import/fmd2/apply',
      payload: {
        token: preview.analyzeToken,
        favorites: true,
        settings: ALL_SETTINGS,
        credentials: [SCRIPTED_MODULE_ID, 'proxy'],
      },
    });
    expect(res.statusCode).toBe(200);
    const report = res.json();
    expect(report.credentials.imported).toEqual([]);
    expect(report.credentials.skipped).toEqual([
      { moduleId: SCRIPTED_MODULE_ID, reason: 'FMD_WEB_SECRET is not configured — accounts are unavailable' },
    ]);
    expect(report.settings.applied.map((s: { key: string }) => s.key)).toEqual(ALL_SETTINGS);
    expect(report.favorites).toMatchObject({ created: 2, updated: 0, unchanged: 0, saveToPathsDropped: 1 });
  });

  it('apply carries favorites, the downloaded history and settings; the next check downloads only the new chapter', async (): Promise<void> => {
    const preview = await analyze();
    const res = await boot!.runtime.app.inject({
      method: 'POST',
      url: '/api/import/fmd2/apply',
      payload: { token: preview.analyzeToken, favorites: true, settings: ALL_SETTINGS, credentials: ['proxy'] },
    });
    expect(res.statusCode).toBe(200);
    const report = res.json();
    expect(report.favorites).toEqual({
      created: 2,
      updated: 0,
      unchanged: 0,
      skipped: [{ label: `Gone Title <${GONE}/series/gone-title>`, reason: 'site not installed (unknown catalog id)' }],
      unmappedSiteIds: [{ id: GONE, count: 1 }],
      saveToPathsDropped: 1,
    });
    expect(report.downloadedLedgerRowsApplied).toBe(2);
    expect(report.downloadedLedgerSkipped).toEqual([]);

    // Favorites: FMD2 fields verbatim (UTF-8 title, '0'/'1' status, the
    // enabled flag, the local-time stamp read as written).
    const favorites = (await boot!.runtime.app.inject({ method: 'GET', url: '/api/favorites' })).json().favorites as {
      url: string;
      title: string;
      status: string;
      currentChapter: number;
      enabled: boolean;
      autoDownload: boolean;
      dateAdded: string;
    }[];
    // (currentChapter is the file's until the first check — the scheduler
    // checks a new favorite at once, so it is asserted after the check.)
    expect(favorites.map(({ url, title, status, enabled, autoDownload, dateAdded }) => ({
      url, title, status, enabled, autoDownload, dateAdded,
    }))).toEqual([
      { url: ALPHA, title: 'Alpha Quest', status: '1', enabled: true, autoDownload: true, dateAdded: '2025-06-01T10:00:00.123Z' },
      { url: BETA, title: 'Bêta Saga ✓', status: '0', enabled: false, autoDownload: true, dateAdded: '2025-06-02T11:30:15.000Z' },
    ]);

    // Settings, including the DCPcrypt-sealed proxy login decrypted.
    const settingsService = boot!.runtime.services.settings!;
    const state = settingsService.get();
    expect(state.proxy).toEqual({ type: 'SOCKS5', host: '10.0.0.5', port: '1080', user: 'proxyuser', pass: 'pässwörd ✓' });
    expect(state.performance).toEqual({ requestTimeoutSeconds: 30, retryCount: 5, parallelChapters: 3, threadsPerChapter: 4 });
    expect(state.output).toMatchObject({ format: 'cbz', unicodeReplacement: true, unicodeReplacementChar: '_', removeMangaName: true });
    expect(settingsService.getFavoritesSettings()).toEqual({ checkAtStartup: false, intervalMinutes: 90 });
    const module = ((await boot!.runtime.app.inject({ method: 'GET', url: '/api/modules' })).json().modules as {
      id: string;
      enabled: boolean;
      proxy: unknown;
    }[]).find((row) => row.id === SCRIPTED_MODULE_ID)!;
    expect(module.enabled).toBe(true);
    expect(module.proxy).toMatchObject({ type: 'HTTP', host: 'site-proxy.lan', port: '3128' });

    // Downloaded history: the ledger marks chapters 1-2 on the manga page
    // (plus 3 once a check has queued it — FMD2 writes it at enqueue).
    const info = (
      await boot!.runtime.app.inject({ method: 'POST', url: '/api/info', payload: { moduleId: SCRIPTED_MODULE_ID, url: ALPHA } })
    ).json();
    expect(info.downloaded).toEqual(expect.arrayContaining(['/manga/alpha-quest/ch/1', '/manga/alpha-quest/ch/2']));

    // A series downloaded in FMD2 but never followed keeps its history
    // too: its manga page marks chapter 1 as downloaded.
    const gamma = (
      await boot!.runtime.app.inject({
        method: 'POST',
        url: '/api/info',
        payload: { moduleId: SCRIPTED_MODULE_ID, url: `${BASE}/manga/gamma-story` },
      })
    ).json();
    expect(gamma.downloaded).toEqual(['/manga/gamma-story/ch/1']);

    // The site now has chapter 3: only it is new, and only it downloads
    // (whether the scheduler's first check or this one finds it).
    const check = await boot!.runtime.app.inject({
      method: 'POST',
      url: `/api/favorites/${encodeURIComponent(`${SCRIPTED_MODULE_ID}${ALPHA}`)}/check`,
    });
    expect(check.statusCode).toBe(200);
    expect(check.json().favorite.currentChapter).toBe(3);
    const inbox = (await boot!.runtime.app.inject({ method: 'GET', url: '/api/inbox?view=new' })).json() as {
      entries: { chapterLink: string }[];
    };
    expect(inbox.entries.map((entry) => entry.chapterLink)).toEqual(['/manga/alpha-quest/ch/3']);
    const jobs = (await boot!.runtime.app.inject({ method: 'GET', url: '/api/jobs' })).json().jobs as {
      payload: { chapterLink: string };
    }[];
    expect(jobs.map((job) => job.payload.chapterLink)).toEqual(['/manga/alpha-quest/ch/3']);
  });
});
