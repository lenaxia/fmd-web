/**
 * Curated default bootstrap catalogs (launch defect (c)): the four
 * FMD2 dist-config default IDs are unfit as defaults (observed dead
 * upstream during the launch attempt — FMD2-DB periodically purges
 * retired sites), so the D20 bootstrap ships a curated set instead.
 * WHAT IS VERIFIED, exactly: every ID below registers as a module of
 * the pinned FMD2 tree with a non-adult category (offline gate
 * server/test/runtime/catalog-defaults-sfw.test.ts) and its FMD2-DB 7z
 * answers HEAD 200 (network-gated server/test/live/defaults-live.test.ts,
 * re-run on demand). On 2026-12-28 a live search + GetInfo through
 * fmd-web also returned full chapter lists for all three (story 29
 * evidence). Chapter DOWNLOADS are NOT verified: from the story-29
 * sandbox MangaKakalot / MangaNato chapter pages answered a Cloudflare
 * challenge. MangaKatana's page list now resolves (story 36: liberal
 * json(), checked offline against the recorded chapter page).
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
  // MangaKatana (English)
  '29826228ef9e4d1bad17f4c22e8d9951',
  // MangaKakalot (English)
  '74674292e13c496699b8c5e4efd4b583',
  // MangaNato (English)
  'fa8bb4d1ceea4c8fa0e98c00755f95d4',
];
