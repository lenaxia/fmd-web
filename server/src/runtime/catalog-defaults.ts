/**
 * Curated default bootstrap catalogs (launch defect (c)): the four
 * FMD2 dist-config default IDs are unfit as defaults (observed dead
 * upstream during the launch attempt — FMD2-DB periodically purges
 * retired sites), so the D20 bootstrap ships a curated set instead.
 * WHAT IS VERIFIED, exactly: every ID below registers as a module of
 * the pinned FMD2 tree with a non-adult category (offline gate
 * server/test/runtime/catalog-defaults-sfw.test.ts) and its FMD2-DB 7z
 * answers HEAD 200 (network-gated server/test/live/defaults-live.test.ts,
 * re-run on demand). Live from the sandbox on 2026-12-29 (story 44,
 * evidence tsk-noble-factory-scores.md), one search / info / page list /
 * image each, through the app's own engine and image downloader:
 *  - MangaKatana: search, info, page list (50 pages) OK. The image fails
 *    on the DEFAULT "Server 1" (i1.mangakatana.com answers 403 without a
 *    Referer; FMD2 sends none either, uDownloadsManager.pas:369-381, and
 *    MangaKatana.lua has no OnBeforeDownloadImage: site drift). With the
 *    module option "Server preference" = Server 2 (`svrpref` 1, `?sv=mk`,
 *    i7.mangakatana.com) the image downloads (200, JPEG). A fresh data
 *    dir is seeded with that user setting (FIRST_RUN_MODULE_OPTIONS
 *    below); a dir upgraded from 0.5.x gets it once from
 *    module-option-migrations.ts unless the user stored a value.
 *  - MangaKakalot / MangaNato (templates/MangaBox.lua): search and info
 *    (chapter list) OK; the chapter page answers a Cloudflare managed
 *    challenge (403, `cf-mitigated: challenge`) from the sandbox, so the
 *    page list and image are NOT verified (known issue).
 * No verified replacement exists: MangaPill downloads but has no FMD2-DB
 * catalog (404), and the bootstrap installs catalogs; the English SFW
 * candidates probed (WeebCentral, MangaTown, MangaFreak) were challenged,
 * listed no pages, or returned no chapters.
 *
 * The list is a FIRST-RUN install only (story 43): changing it never
 * installs anything on a data dir that already bootstrapped
 * (bootstrap.ts BOOTSTRAP_STATE_FILE).
 *
 * SFW BY DEFAULT (owner decision, ROADMAP-1.0 / story 29): no adult
 * catalog ships in the starter set — a first run must not surprise
 * (the old set carried Hentai2Read). Adult catalogs stay one Install
 * away in the Settings → Sites registry; the offline gate
 * server/test/runtime/catalog-defaults-sfw.test.ts reads each ID's
 * FMD2 Category from the pinned tree and fails on an adult one.
 * Mainstream English first: the 2026-12-28 re-verification found the
 * previous KLManga / InManga / MangaPark.me members behind a
 * challenge page or unreachable.
 *
 * Lives in SERVER CONFIG, not env: FMD_BOOTSTRAP_CATALOGS (csv) still
 * overrides it entirely for compose/e2e/dev.
 */
export const DEFAULT_BOOTSTRAP_CATALOGS: readonly string[] = [
  // MangaKatana (English) — downloads with Server 2 (seeded on a fresh dir)
  '29826228ef9e4d1bad17f4c22e8d9951',
  // MangaKakalot (English) — chapter pages behind a Cloudflare challenge here
  '74674292e13c496699b8c5e4efd4b583',
  // MangaNato (English) — chapter pages behind a Cloudflare challenge here
  'fa8bb4d1ceea4c8fa0e98c00755f95d4',
];

/**
 * Module option values a FRESH data dir starts with (seeded by the
 * first-run bootstrap into the same per-module settings store the
 * Settings → Sites → Configure editor writes, so the user sees and can
 * change them). A value the user already stored is kept. Existing data
 * dirs that predate a seed get it from the one-time
 * module-option-migrations.ts entry, never from this list. A stored user setting, not a
 * module edit: MODULE.GetOption returns it like FMD2's bound value
 * (LuaWebsiteModules.pas:921-950).
 *
 * MangaKatana `svrpref` = 1 (Server 2, `?sv=mk`): the module's default
 * Server 1 CDN (i1.mangakatana.com) answers 403 through an nginx Referer
 * check, and FMD2 sends no Referer (uDownloadsManager.pas:369-381) —
 * Server 2 serves the same pages without one (verified live 2026-12-29).
 */
export const FIRST_RUN_MODULE_OPTIONS: Readonly<Record<string, Readonly<Record<string, boolean | string | number>>>> = {
  // MangaKatana — Server preference: Server 2
  '29826228ef9e4d1bad17f4c22e8d9951': { svrpref: 1 },
};
