# Changelog

All notable changes to fmd-web are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions are
semver (0.x = pre-1.0 development line).

## [Unreleased]

## [1.0.0] — 2026-12-31

The first stable release. 0.5.0 made the pipe safe and correct when
nobody is watching, 0.6.0 made it last (a portable data dir, headless
alerts, outbound hardening), and 0.7.0 made the UI and API honest. 1.0.0
closes the 1.0 readiness gaps on top of 0.7.0 (`v0.7.0..` → main
`b127e0d`, PRs #43, #45, #47, #49, #51–#61, #63 and #64): a stopped favorites
scheduler is retried, warned about and announced by webhook, the weekly
site-liveness run finishes, the app is axe-clean on its pickers and
toggles, MangaPill covers load, upgraded data dirs get MangaKatana's
working image server, and a manual acceptance workflow runs the compose,
SSO, upgrade, backup and soak checks on an image. The highlights since
0.4.4, the upgrade steps from 0.4.x, 0.5.x, 0.6.x and 0.7.x, the
supported deployment and the full known limitations are in
`docs/RELEASE-NOTES.md` (1.0.0); this section has no Known issues
group. The `ws` 8.23.4 fix for two high-rated denial-of-service
advisories on `/ws` (GHSA-rx28-c24h-x234, GHSA-w7p6-25gg-jppr) is
listed under Fixed.

### Added

- **1.0 acceptance workflow (story 65, `tsk-lunar-radar-drills`)** —
  `.github/workflows/acceptance.yml` (manual, `workflow_dispatch` with an
  image tag or `build`, amd64) runs the docker legs of the 1.0 acceptance
  battery: the README quickstart (compose up, `/healthz` version, exposure
  checks, restart), the public overlay with every `FMD_AUTH` value against
  a local SSO stub (deny without a session, allow with one, no
  client-chosen forwarded host), upgrades from the published releases with
  seeded data, a volume backup restored into a new project, and a
  45-minute hands-off soak on the offline mock site (no duplicate or
  repeated downloads across restarts, every webhook signed). The bundled
  Caddyfile now drops client-sent `Remote-*`, `X-Authentik-*` and
  `X-Auth-Request-*` headers before the SSO snippet, and the oauth2-proxy
  recipe sets `OAUTH2_PROXY_WHITELIST_DOMAINS` (users land back on the page
  they asked for after login).

- **Webhook alerts for a stopped scheduler; check-failure alerts survive a
  restart (story 72, `tsk-savvy-spiral-restricts`)** — A webhook-only
  operator now hears when scheduled favorites checks stop. Two new event
  classes, `health.degraded` and `health.recovered`, are sent once each per
  episode: `cause: "db_unavailable"` when 3 scheduler passes in a row
  (about 2 minutes) could not read the favorites from the database,
  including reads that fail from the first pass after boot (if `app.db`
  cannot be opened at all, the process exits at boot and sends no
  webhook), and `cause:
  "scheduler_stalled"` when favorites are scheduled but no scheduled check
  has started for 3 × the interval (the 0.7.x stall warning). Nothing more
  is sent while an episode lasts. An open episode is kept in the data-dir
  file `health-episodes.json` (not in `app.db`, which may be what failed),
  so a restart inside it is not announced twice and the restart after a
  repair still sends the one `health.recovered`. The new `health` toggle (Settings → Webhook, "Scheduled
  checks stopped or recovered") is on by default. A `failure.digest`
  window that is still open at shutdown is now kept in `app.db` like
  `job.failed`'s and delivered after the restart, at most once, instead of
  being dropped (0.7.0 known issue).

### Changed

- **Changelog fragments: one file per change, assembled at release (story 60,
  `tsk-wrinkled-beacon-snorts`)** — a change now adds its entry as
  `changes/unreleased/<slug>.md` (front matter `type: added | changed | fixed
  | security | known-issue`, then the text) instead of editing
  `CHANGELOG.md`, so merging one PR no longer forces a CHANGELOG rebase and a
  new CI run on every other open PR. Release prep runs `npm run
  changelog:assemble -- --version X.Y.Z --date YYYY-MM-DD`, which moves the
  fragments into a dated `## [X.Y.Z]` section grouped as Added, Changed,
  Fixed, Security, Known issues, deletes them, and leaves `[Unreleased]`
  empty. A second run changes nothing. The new `changelog` workflow fails a
  PR that changes product code without a fragment (label or description
  line `changelog: none` for docs/CI-only work) or that edits `CHANGELOG.md`
  without bumping the `package.json` version. The GitHub Release body still
  comes from the assembled section (`scripts/release/notes.ts`, unchanged).
  See `CONTRIBUTING.md`.

- **The 0.7.0 release notes list every PR, and the release examples name
  `v0.7.0` (story 69, `tsk-vanilla-moonlight-sings`)** — the 0.7.0 section
  of `docs/RELEASE-NOTES.md` now gives the full range up to the tagged
  commit (`v0.6.0..528c1fd`, which adds PRs #44, #46, #48 and #50) and
  includes the file-state badge contrast fix (story 62). The "pushing
  `v*`" release examples in the README and the runbook use `v0.7.0`
  instead of `v0.6.0`.

### Fixed

- **No axe violations on empty pickers and toggle lists (story 71,
  `tsk-robust-engine-tasks`).** When the Transfer site picker had no
  matching site, its "No site matches …" text sat inside the list that
  screen readers treat as a listbox. axe flags that as
  `aria-required-children` (critical). The empty message for every
  search list, the command palette included, now renders after the list
  in a polite live region, so screen readers also announce it. The
  webhook event switches, the "Remove the stored secret" checkbox (in
  Settings and in the first-run Notify step), the two Output renaming
  toggles and the Import-from-FMD2 opt-ins are now 24 px targets and no
  longer shrink on narrow phones. Before, they were 16 px (13 px for the
  import opt-ins) on a 24 px pitch. That passed the WCAG 2.5.8 spacing
  exception by exactly 0 px, so any sub-pixel layout change made it an
  axe `target-size` violation (serious). On phones the import opt-ins and
  the secret checkbox also get the 44 px touch row. Also fixed: the dialog
  and sheet close button (×) was a 16 px target on desktop; it is now a
  24 px button, with the icon still 16 px in the same place. The site
  Configure option checkboxes and the site proxy override no longer
  shrink to 13 px next to a long label on phones. An Inbox series title
  no longer reaches under its "Download all" button. The mobile/a11y axe
  run now includes WCAG 2.2 target-size, which axe leaves off by default. New mobile/a11y
  fixtures check every case at 390, 360 and 1280 px in both themes. They
  also check that any toggle smaller than 24 px anywhere in Settings
  clears the spacing exception by at least 2 px. These were found by the
  PR #39/#40 reviews and the 1.0 readiness audit (GAP-B).

- **Upgraded data dirs get MangaKatana's working image server; anti-bot
  blocked starter sites are reported, not warned (story 73,
  `tsk-claret-toolbar-thirsts`)** — an upgraded data dir in which no
  *Server preference* was ever saved (one that started on 0.5.x or
  earlier, before the first-run seed existed) kept MangaKatana on the
  module default Server 1, whose
  image CDN answers 403, so every MangaKatana download failed until the
  user changed it by hand. Its first boot on this version now stores
  Server 2, the value a fresh install is seeded with, but only when no
  value was ever saved for that option. A saved choice, Server 1 included,
  is kept. The migration runs once per data dir (recorded in `app.db`
  `modules.option-migrations`) and is logged. FMD2 has no such migration
  because its modules.json saves every option, defaults included, so it
  cannot tell a default from a choice. MangaKakalot and MangaNato chapter
  pages answer a Cloudflare managed challenge to datacenter IPs. A plain
  `curl` with a browser User-Agent from the same AWS address is challenged
  the same way, and FMD2 stops at the same challenge unless FlareSolverr
  is set up, so this is an environment limitation, not a product bug. It
  is now listed as a known issue. The weekly site-liveness check counts a
  site whose every attempt met an anti-bot challenge as **blocked**. A
  blocked site shows in the report and the state file, is not a warning,
  and never escalates to `failed`.

- **`ws` 8.23.4: two denial-of-service advisories closed, and a flaky
  Settings accessibility check made deterministic.** The server's WebSocket
  library moves from 8.23.0 to 8.23.4, which fixes GHSA-rx28-c24h-x234
  (memory exhaustion through retained buffers) and GHSA-w7p6-25gg-jppr (an
  uncaught TypeError while parsing frames). Both are rated high and reach
  every `/ws` connection. The same version also covers the copy jsdom uses
  in the web tests. The moderate `glob`/`minimatch` advisories remain:
  they come in through `archiver` (glob 10), and no patched glob 10
  exists. Separately, the mobile/a11y axe check on the Import-from-FMD2
  preview failed once on CI because axe ran while the `?section=import`
  deep link was still smooth-scrolling (about 2,800 px). In that frame axe
  reported the Output "replacement character" field (`#output-unicode-char`)
  as partly hidden under the sticky section bar. The field itself is
  64×36 px on desktop and 64×44 px on phones, and nothing changed in the app.
  Every axe run in that spec now waits until the page stops scrolling. A new
  check confirms the wait really outlasts the deep-link scroll. It fails if
  the check goes back to a fixed 300 ms wait. Another new check measures
  every text field, number box and select in Settings: each must be at
  least 24 px at 1280 px and 44 px tall on phones, in both themes.

- **v0.7.0 audit P3s (story 63)** — A chapter in the downloaded list that
  this server never stored a file for (FMD2 history import, a transfer, a
  queued chapter) no longer reads as a red `missing` on the manga page: it
  keeps the downloaded row and reads **no file recorded** (FMD2 marks it
  downloaded from the list alone), and `GET /api/library/title-files` gives
  it the new state `ledger_only`; `missing` now only means a stored file is
  gone. The manga page's error state has its h1 and tab title. A download
  started from the manga page after a site transfer goes into the series'
  existing folder instead of a new `<title> [<site id>]` one. A series that
  0.7.0 already split keeps both folders, and new downloads go to the
  original folder; no file is moved. To merge them, move the files into the
  original folder and run Rescan, which now re-links a file moved between
  two folders of the same series. Where both folders hold a file with the
  same name, the other site's leftover entry is deleted by hand (runbook
  § "Library: a series split into two folders"). docs/API.md
  now covers `lastCheckFailure`, `options[].caption`, pre-dedup facet
  counts and foreign-host chapter links, and the webhook route says
  proxy-failed deliveries are parked.

- **Fixed: MangaPill covers load; focus and other P3 follow-ups (story 61,
  `tsk-basic-column-pricks`)** — `/api/cover` now also serves a cover url
  that the site's module itself returned, from any manga info read since
  the start or stored on a favorite. Before, it only fetched covers from
  the module's own domain and a short list of image CDNs, so MangaPill
  (covers on `cdn.readdetectiveconan.com`) showed "No cover" everywhere.
  The url must match exactly, apart from rotating `token`/`ttl` params;
  other urls on that host are still refused, so the proxy is still not
  open, and `FMD_HTTP_ALLOW_HOSTS` and the private-address guard still
  apply. FMD2 also loads whatever cover url the module returned
  (`uGetMangaInfosThread.pas:143-147`). Smaller fixes:
  - After **Add by URL → Preview**, focus moves to the preview's title,
    so Tab reaches Follow. A failed preview returns focus to the field.
    Before, focus fell to the page.
  - Leaving a favorite's inline Rename (Esc, Cancel or Save) puts focus
    back on its actions button.
  - The Attention nav badge is announced as "N need attention", because it
    counts failing favorite checks as well as failed downloads.
  - AVIF detection reads `ftyp` boxes with a size of 0 (to the end of the
    file) or 1 (64-bit size).
  - `package.json` `engines.node` is now `>=22.19.0`, the floor the
    runtime dependencies declare (undici 8 needs 22.19; it said `>=20.10`).
    The Docker image runs Node 24 and is not affected.
  - Docs: WebSocket frames may gain fields and new frame types, so clients
    ignore what they do not know (as the webhook payloads already said).
    The runbook's IPv6 sidecar firewall gets the host-resolver exception
    the IPv4 block has, and a note to list a GUA resolver inside `LAN6` in
    `DNS6`.
  - Tests: the forbidden-fill contrast scan also catches near-solid fills
    (`bg-success/90`) and CSS files. The HTTP drain tests no longer use
    wall-clock upper bounds. The runbook log-quote check reads every
    fragment.

- **Scheduler watchdog and interval fixes (story 75,
  `tsk-worldly-sturgeon-leaves`).** If the database is down from the
  moment the app starts, the favorites scheduler is now reported as
  stalled after 3 × the default check interval, in the log and as
  `fmd_favorites_scheduler_stalled` on `GET /api/metrics`. Before, it
  only learned the interval from a listing that worked, so it never
  counted as stalled. When checks start again, the "scheduled checks are
  running again" line is logged by the pass that runs them. Before, it
  could come up to 15 min late. An `FMD_FAVORITE_INTERVAL_MS` below one
  minute is now clamped to 1 min, with a warning at startup. Before, a
  value under 30 s rounded to 0 minutes, which silently turned scheduled
  checks off. If the download lane's registry readiness check throws, it
  is logged once per run of failures instead of not at all.
  When an upgrade keeps a saved MangaKatana Server setting other than
  Server 2, the startup log now says to switch it to Server 2 by hand if
  downloads fail.

- **Favorites scheduler resilience (story 68, `tsk-shaded-vocalist-mines`)** —
  If the database failed while the favorites scheduler was reading the
  favorites list, scheduled checks stopped until a restart, without any
  message: the same silent stall as the early-timer bug fixed in 0.7.0,
  reached another way. Now a failed read is retried every 60 s and logged
  once for the whole outage, with one more line when reads work again. The
  check at startup and a changed check interval are retried the same way.
  A new warning appears when favorites exist but no scheduled check has
  started for 3 × the check interval, and `GET /api/metrics` shows the
  same state (`fmd_favorites_scheduler_stalled`,
  `fmd_favorites_scheduler_last_check_timestamp_seconds`,
  `fmd_favorites_scheduler_list_failures`). The same review fixed three
  smaller cases of an error stopping a background loop: a webhook waiting
  for the proxy is no longer lost when the settings read fails, the
  download queue no longer stays stuck waiting for the module registry
  when its readiness check or its log line fails, and a download worker
  no longer stops when writing its log line fails.

- **The "preferred site" star is a full-size target on every site-picker
  row (story 76, `tsk-tidal-sunrise-plumbs`).** On a 390 px phone, a row
  whose catalog is not installed fitted its name and the Install button
  on one line and pushed the star onto a line of its own, where it was a
  44 × 16 px target (axe `target-size`, serious, in both themes; seen on
  real sites such as ARESManga and Azora Manga). The Install button and
  the star now wrap together, and the star is always at least 44 px
  tall, at 390, 360 and 1280 px. The same rows in the first-run site
  list get the fix too; the search site filter and the Transfer site
  picker have no star and were already fine. The mobile/a11y tests now
  include catalog-required rows with long names, in a short and in a
  virtualized (over 100 sites) list, scroll each star on screen, measure
  it and run axe with it in view; the touch-target audit covers the
  picker with those rows. Found by the v1.0.0-rc1 pre-tag audit (GAP 1).

- **The weekly site-liveness run finishes (story 70,
  `tsk-arctic-wagon-seizes`)** — every scheduled run had failed. The early
  ones never got past the build. The latest (2026-12-28) died after 73 min
  with `JavaScript heap out of memory` (exit 134): MangaDex's directory
  listing ignores the page index and walks the whole catalog, and the
  harness ran it on its own main thread, where nothing could stop it. Each
  site's directory sample now runs in its own process, capped at 120 s and
  a 1 GB heap, so a hung or runaway module is that site's `skipped` week
  with the reason. Each site gets at most 10 min of series attempts, no new
  site starts after 240 min, and the state files are written after every
  site, so a run that ends early still keeps what it checked. The harness
  and the listing child now also set the V8 wasm flag from story 40, which
  they never loaded. The workflow uploads the report (and a node report on
  a fatal V8 error) on every run, and commits the state back only on
  `main`. See docs/runbook.md "Weekly site-liveness run".

- **The '/' search shortcut is no longer lost while the page starts (story
  74, `tsk-mild-rift-hauls`)** — the '/' and Cmd/Ctrl+K listener was attached
  in a React effect that runs only after the app's first render, so a key
  pressed as soon as the page loaded could be dropped and the page stayed
  where it was (seen once in about 60 CI runs as a failure of
  `search-home.spec.ts`). The listener is now installed when the app's
  script starts, before the first render: a '/' pressed at that point still
  opens the search home with the input focused, and a Cmd/Ctrl+K is held
  until the shell can open the palette. '/' typed inside a text field, and
  '/' while the palette is open, are still left alone. The shell now sets
  `data-app-ready` on `<html>` once it is mounted; the search-home e2e spec
  waits for it instead of racing the first render, and a new stress test
  presses '/' on 15 fresh page loads the moment the document is
  interactive (it fails on the old code within 1–2 loads).

- **The acceptance soak counts scheduled favorites checks only (story 75,
  `tsk-worldly-sturgeon-leaves`).** The soak's minimum number of
  `favorites.digest` webhooks used to count the startup check after each
  restart too, so two restarts let a run with too few scheduled checks
  pass. The minimum now counts scheduled checks only. The startup check
  after each restart is still asserted on its own.

- **The "preferred site" star is visible in the light theme (story 67,
  `tsk-fierce-border-verifies`)** — the filled star that marks a
  preferred site in the site picker and the first-run site list was
  amber-500 and measured 2.05:1 on the light page (1.88:1 on a hovered
  row), below the 3:1 that WCAG 1.4.11 asks of a state indicator. It now
  uses a new `--preferred` theme token: a darker amber in the light
  theme (4.42:1 or more, hovered included) and the same amber as before
  in the dark theme (7.79:1 or more). The token-contrast test now checks
  state icons at 3:1 on every surface in both themes, and the
  mobile/a11y fixtures measure the pressed star in the browser, at rest
  and hovered, at 390, 360 and 1280 px. Also from the v0.7.0 reviews:
  the README and `docker/compose.yml` image pins name `v0.7.0`; the
  REVERSE-PROXY nginx note says when `$host:$server_port` is right and
  when it is not (behind a TLS edge on another port); and the SSO recipe
  test rejects `$http_host` anywhere in the SSO nginx blocks, sign-in
  redirects included. Found by the v0.7.0 pre-tag audit (GAP 11 and
  GAP 8) and the PR #48 review.

- **The command palette's result list no longer points screen readers at
  an option that is gone (story 77, `tsk-torrid-elephant-refrains`).**
  cmdk marks the active option on the search field and on the result
  list (`aria-activedescendant`). An earlier fix (story 55) kept only the
  field's reference in step with the list. When a query was typed key by
  key, the list kept the id of an option the filter had just removed. axe
  reported this as `aria-valid-attr-value` (critical) in both themes, at
  390 and 1280 px. Both references now always name the option that is
  selected, or are removed when nothing is selected. Arrow-key navigation
  and what the focused search field announces are unchanged. A new
  mobile/a11y test types the query one key at a time and then arrows
  through the results, checking both references and axe (WCAG 2.2 AA)
  after every step. The existing test filled the query in one step, so it
  never reached this state. Found by the 1.0 mobile/a11y audit (MA-01).

- **Dialogs fit the phone screen, and their buttons can always be tapped
  (story 78, `tsk-retro-harvest-types`, v1.0 mobile/a11y finding MA-03).**
  On a phone held sideways (844 × 390), the Transfer site dialog was
  taller than the screen and could not scroll, so Close, Cancel and
  Transfer could not be reached. Upright phones hit the same problem once
  the mapping preview appeared: Close and Cancel went off-screen at
  390 × 844, and only 25 px of Transfer was left at 360 × 740. Every dialog
  is now at most the screen's height and scrolls inside itself. Its
  buttons stay pinned to the bottom edge, and on a touch screen they are
  at least 44 px tall at every width, landscape included, as is the
  Close button. The Import list dialog with a long list loaded, which went
  off-screen at 320 × 568 and in landscape, and Change save-to, whose
  buttons were 36 px tall in landscape, get the same fix. On phones the
  Transfer, Import list and Change save-to dialogs also keep a 16 px
  margin from the screen edges. New phone tests cover 320 × 568, 360 × 740,
  390 × 844 and 844 × 390, including after a mapping preview. Desktop
  layout is unchanged.

- **Import list and the command palette pass the 1.0 accessibility bar
  (story 81, `tsk-spurious-wardrobe-picnics`, follow-ups from the #72
  review).** In Import list, the report that lists a loaded file's entries
  is now a labelled scroll region ("Import report") that you can reach with
  Tab and scroll with the arrow keys. axe used to flag it as a serious
  `scrollable-region-focusable` violation at every size, in both themes.
  The palette's Close button no longer covers the right end of the search
  box on phones or desktops. A very long file name in Import list now
  truncates instead of making the dialog scroll sideways.

- **A focused control is never hidden under a dialog's buttons (story 80,
  `tsk-usable-tabby-prosper`, v1.0.0-rc2 accessibility findings NEW-1(a)
  and NEW-1(b), a side effect of the story 78 dialog fix).** Since rc2 a
  long dialog's buttons were pinned over content that scrolled underneath
  them. In the Transfer site dialog, pressing Tab to "Clear downloaded
  chapter list" left the checkbox completely under the buttons at
  320 × 640, at 360 × 740 after a mapping preview, and on a desktop at
  200 % zoom (WCAG 2.2 AA 2.4.11, Focus Not Obscured). At 320 × 640 the
  buttons also covered "Check mapping" once a target site was picked (axe
  target-size, serious). Now only the dialog's content scrolls, and the
  buttons sit below it, so nothing can rest under them. A control reached
  with Tab, including when focus wraps from the last control back to the
  first, scrolls into view inside the content. The Close button stays in
  its corner instead of scrolling away. Import list, Change save-to and
  every other dialog get the same fix, and a long file name in Import
  list no longer pushes "Choose list file" past the screen edge. The
  story 78 guarantees still hold: the dialog fits the screen, its buttons
  stay on screen, and on touch they are at least 44 px. Dialogs look the
  same as before when their content fits.

- **Site-liveness state commit survives a dirty checkout during a push race (story 85, `tsk-valiant-lobster-picnics`)** — when `main` moved during the weekly run and the runner checkout had a modified tracked file, the retry's `git rebase` refused the dirty tree and the "Commit liveness state" step failed with exit 128. It now rebases with `--autostash`, and any rebase that cannot run falls back to re-committing this run's state files on the new tip. The release notes now also say that a green site-liveness run means the check ran, not that every site works, and where per-site health is recorded: read each site's `lastOutcome` in `liveness.json`, because a skipped site keeps `status: ok`.

## [0.7.0] — 2026-12-30

"Honest UI & API": the desktop, mobile/accessibility, API and operator
dry-run fixes, secrets sealed at rest, XPath parity with FMD2 and the
phase-2 formal fixes on top of 0.6.0 (`v0.6.0..` → main `08d8106`, PRs
#23 and #28–#42). Upgrade steps and the full known issues list are in
`docs/RELEASE-NOTES.md` (0.7.0). The entries below are grouped by kind.
An entry that covered several kinds is split along its own sentences,
and every part keeps its story reference: story 46 (P3 sweep: logged
review/audit follow-ups), story 49 (Settings secrets sealed at rest +
favorites `unseenCount`) and story 50 (Operator dry-run fixes: durable
`job.failed`, patched HTML parser, doc drift).

### Added

- **Favorites `unseenCount` (story 49)** — Favorites gain an additive
  `unseenCount` (the favorite's unseen Inbox arrivals, cleared by Seen /
  Caught up) next to `newChapterCount` (new in the last check), and the
  Favorites badge uses it, so after Caught up the API and the badge
  agree.

- **Formal re-verification, phase 2: story 39's favorites fixes hold
  (story 31, `tsk-secluded-orange-pearls`)** — the TLA+ FavoritesPipe
  model now states the F9, F13 and F17 fixes as they shipped (PR #20),
  checked against main `fad175f`. On it every safety configuration and
  the liveness configurations pass. A crash between finalize and `done`
  no longer downloads the chapter again. The favorites digest is still
  sent when a sweep outlasts the interval. A single truncated listing at
  the first check after a 0.4.x upgrade no longer floods the backlog.
  Each fix switched back off in the model brings its violation back.
  New, not fixed here (F18, low): the upgrade seed's bar is a chapter
  count, so two truncated listings in a row, or one that drops an old
  chapter while a new one appeared, can still flood part of the backlog.
  A check-missing during the seed also lowers the bar. Still open after
  a code re-check: JobLifecycle F6 (the lane has no bound of its own on
  a hung download handler, although every await in it now has a
  deadline) and EngineState F6 (up to two concurrent anti-bot solves per
  site, one per engine thread). No product code changed. The run scripts
  no longer kill TLC by parent PID. (Story 48, under Fixed, then fixed
  F18, JobLifecycle F6 and EngineState F6.)

### Changed

- **Mobile/API dry-run polish (story 56, `tsk-lunar-henna-orders`)** —
  on a phone the content you came for is on the first screen: with
  results showing, Browse drops its helper line and folds the scope
  controls and per-site chips behind one **Search options** toggle (the
  Add-by-URL box moves below the results), and Downloads folds its
  search, bulk actions and filters behind one **Search and filters**
  toggle. Settings on a phone shows one section at a time (the section
  chips switch it; Sites is the default), a site with no stored account
  is one line until you tap **Add account**, and every Settings control
  is a 44 px target (the touch audit now checks every section whole, not
  just the top of the page). Plain words replace developer jargon:
  **Live updates** instead of "event stream", one **not working** badge
  instead of `known broken: madara.…` (the flags are in its tooltip),
  and a vocabulary gate keeps them out. The onboarding's inline links
  are underlined (they measured 1.11:1 against the text around them; the
  token-contrast test now checks every accent link). The bottom nav
  shows "Downloads" whole, and a landscape phone gets every top tab and
  no `Ctrl K` hint. The all-sites search keeps one relevance order
  across pages (docs/API.md "Order"): each site's catalog streams in the
  ranking order and the union merges them, so an exact-title match is no
  longer several pages in. The first-run starters show whether each site
  actually answered (checked once on that step) instead of "ready" for
  all three.

- **Desktop dry-run polish (story 54, `tsk-crystal-tram-pearls`)** — the
  proxy form keeps the saved proxy right after **Save proxy** (it showed
  `none` until a reload, and a second Save would have wiped it). The
  Inbox groups arrivals **by series** (one header with **Download all**
  and **Seen all**; a long series shows its newest five and **Show
  all**), **Seen all** works on a series of any size (the
  acknowledgement goes in requests of at most 500, the API limit),
  orders a big check newest-first by the site's chapter order instead of
  as text (`GET /api/inbox` breaks same-time ties by an arrival
  sequence, not the chapter link; existing rows keep their order), and
  scrolls a 1,000-row series in a window. Adult sites come **last** in
  Browse → sites, the category chips, Settings → Sites (including the H
  status filter: Standard first) and the account forms, the Browse
  home's "Start from a category" chips no longer suggest Adult, and
  **Transfer site** picks its target from a searchable list (sites with
  an installed catalog first, Adult last) instead of a 454-option
  select. Actions confirm themselves: **Retry all** in Attention always
  confirms (its toast was lost when the retried group left the page
  first), **Follow** confirms and offers **Follow + auto-download** on
  the manga page, **Unfollow** asks first and confirms, and a queued
  download links to Downloads. Carried-over desktop findings: a site
  with no published list stops offering Install catalog and says to open
  titles by URL; FMD2 status codes read as words (`Ongoing`, not `1`)
  and the Browse status filter sends FMD2's code, so it matches the
  catalog again; the manga page shows the summary once, has one arrow on
  its back link and folds the request preview into a developer section;
  Shift-click selects a chapter range and the sort order is remembered;
  Library → Orphans no longer also says "No chapters downloaded yet" and
  a missing file points to the manga page instead of a dead download
  link; Settings says why **Send test** is disabled, the sidecar "off"
  pill is no longer red, and Diagnostics no longer promises a v0.4 log
  viewer; the command palette finds followed series, offers **Search all
  sites for "…"** and **Pause/Resume all downloads**; the onboarding
  Files step names the real folder and check cadence.

- **Doc drift (story 50)** — Docs: the README compose sets
  `stop_grace_period: 30s` and gains a loopback-only Caddy recipe for
  the process twin; the API docs show site-relative chapter links and
  say how to resolve them, and explain why a job's `failureCause` and
  its triage group can differ; the OpenAPI Diagnostics text names
  `/api/metrics`.

- **Release-gate flakes removed (story 46)** — CI: the image-run step no
  longer syncs live GitHub (`FMD_BOOTSTRAP_DISABLE=1`), the e2e drain is
  timed on a monotonic clock, and an http-drain test waits on an event
  instead of a fixed sleep.

- **Docs tell the truth: README, runbook, user guide, API, real
  screenshots (story 30, `tsk-valiant-porcupine-speeds`)** — the README
  shows real screenshots (Inbox, Browse, Manga, Downloads, Settings →
  Sites) taken from the e2e fixture app on amd64 CI by the new
  `screenshots` workflow (no live-site content), instead of `_pending_`
  placeholders. Its env-var table now lists every variable the server
  reads (`FMD_WEB_API_TOKEN`, `FMD_WEB_SECRET`, `FMD_CATALOG_7ZZ`,
  `FMD2_TARBALL_API_BASE`, `FMD_SYNC_AUTO_BUMP` were missing), and a
  test (`server/test/docs/readme-env-table.test.ts`) fails when the
  table and the code disagree in either direction. Settings →
  Diagnostics links Prometheus metrics to `/api/metrics` (it pointed at
  `/metrics`, which shows the app), and the About, runbook and
  user-guide links point at `github.com/lenaxia/fmd-web` (they pointed
  at another repository, or at a relative `docs/…` path the server does
  not serve). The runbook gains a headless-alerting section (webhook,
  inbox, triage), and corrects retention (a Settings control, not a code
  edit), the mixed log format and the restart behavior of running
  downloads; API.md says digests come from scheduled sweeps only; the
  user guide lists Settings in its real order with the Webhook section,
  and explains that "Check favorites at startup" never turns the
  schedule off. The README layout, web/README, UX-WORKFLOWS
  (`#/settings?section=import`) and UX-PARITY (marked as a v0.3
  historical record) are brought up to date.

- **XPath compares strings like FMD2: case-insensitively, by the
  InternetTools default collation (story 47,
  `tsk-golden-octave-hauls`)** — FMD2 never changes InternetTools'
  default collation, `case-insensitive-clever` (`xquery.pas:10507`):
  ASCII-only case folding, with digit runs compared as numbers. fmd-web
  now applies it, like FMD2, to `=`, `!=`, `<`, `<=`, `>`, `>=` and `eq`
  … `ge`, to `contains`, `starts-with`, `ends-with`,
  `substring-before`/`-after`, `compare`, `contains-token`, `index-of`,
  `distinct-values`, `deep-equal`, `min`, `max` and `sort`. It also
  applies InternetTools' comparison typing: `"05" = 5` is true, and node
  text is trimmed. Element name tests now match any case (`//IMG`), and
  `name()`/`local-name()` report the source spelling. `not(@x)`,
  `string(@x)` and `json(@data-x)` no longer fail: fontoxpath refuses
  attribute nodes as custom-function arguments, so those expressions
  used to return nothing. That cost Manga18Club and MangaGo every
  chapter, and Pururin and MangaPlusCreators every page. Other modules
  with such expressions: ManhwaTo, MangaTown, Wnacg, MangaDenizi,
  TheBlank, and the GroupLe, WPComics and SPA templates. Oracle batches
  `corpus/fixtures/capture/collation-0033` (182 cases) and
  `module-sample-0034` (17 real module expressions). `css("…")` now
  compiles like InternetTools' CSS parser (`xquery.pas:8749`), so class,
  id, attribute and element matches are case-insensitive too. The
  selectors of EHentai (page count), JapScan (chapters) and 9hentai
  (title) go through it (oracle batch `css-0035`). `@*` and attribute
  unions such as `img/(@data-src|@src)` (MHScans, SubManhwa, NewToki)
  now return attributes in source order, as FMD2 does, instead of sorted
  by name (oracle batch `attr-order-0036`). The corpus gate stays at
  915/915. Still different from FMD2: `node-name()`, and `name()` over
  JSON values.

- **Release prep 0.7.0 (story 58, `tsk-open-oxbow-masks`)** — version
  0.7.0 in every `package.json`, `package-lock.json` and the OpenAPI
  `info.version`; this section; `docs/RELEASE-NOTES.md` 0.7.0 with the
  upgrade notes from 0.6.0 and the known issues re-checked on the
  release candidate.

### Fixed

- **Scheduled favorites checks no longer stop for good (story 66,
  `tsk-insular-shanty-types`; P0, also in 0.6.0)** — the scheduler read
  the clock twice in one pass. When a wake timer fired 1 ms early
  against `Date.now()` (about 1 in 10 long timers does) and the clock
  ticked during the favorites read, the claim saw nothing due, the
  re-arm saw the favorite due and set no timer, and no scheduled check
  ran again until a restart or a favorites change, with no log line
  (found by the PR #49 soak: 6 of at least 11 checks). One clock read
  now serves the whole pass, and the re-arm always leaves a wake while
  favorites wait: when every slot is busy, one 60 s backstop timer
  instead of none. Regression tests: a fake clock that fires every wake
  1 ms early, and a 40-trial real-timer run (38 of 40 trials stalled on
  `90c864c`, none now). The other periodic loops (webhook redelivery,
  lane runner and its stall timer, retention and inbox sweeps,
  bootstrap retry, rate budgets) were checked: none decides on a
  second clock read.

- **Search walks no longer slow down page by page (story 59,
  `tsk-lofty-glacier-covers`)** — following `nextCursor` through a long
  search (`GET /api/search`, and a site's own `GET
  /api/catalog/:id/search`) costs about the same on page 2,000 as on
  page 1. Each catalog now resumes right after the last row it served
  instead of counting past every earlier row, which made each page
  slower than the one before (104 ms → 258 ms over 900 pages in the PR
  #39 review; a 3,400-page walk took more than an hour). Searches
  without a text query (filters only) seek on a new index; the per-site
  search index is rebuilt with it on the first search after the upgrade,
  as it is after every start. The all-sites relevance order (story 56)
  resumes from the last row's ranking key, so a walk continues at the
  same row even after the server re-sorted a site's results. Row order,
  the fixed-size cursor and the `409 restart_search` answer are
  unchanged, and a site search cursor issued before the upgrade still
  resumes where it stopped.

- **Fixed: staging work dirs no longer outlive their job; the FMD2
  import verified against a real FMD2 export (story 57,
  `tsk-misty-coach-rambles`)** — a failed, retrying or cancelled chapter
  keeps its `<data>/staging/work/<key>` dir so that a retry or resume
  can continue from it. Until now, once its job row was deleted or
  pruned by retention, only the next restart removed the dir. A
  long-running server therefore kept every deleted chapter's images, and
  a row pruned at boot kept its dir until the restart after that. The
  server now removes such a dir as soon as no job row can resume from
  it: after a delete (also of a running job, once its handler lets go)
  and after a retention prune. A dir that another row of the same
  chapter still needs stays. The validated "follow re-downloads
  already-downloaded chapters" P1 is re-verified as fixed on the e2e
  fixture site, with nothing fetched again. The FMD2 import is now
  checked against a real `userdata` folder written by FMD2's own
  data-writer units, compiled with FPC from the pinned source
  (`server/test/import/fmd2-real/`). Its CRLF chapter lists, `ptHTTP`
  enum names and DCPcrypt-sealed logins import as the desktop app wrote
  them. That check found three bugs, now fixed. Ticking a site login on
  a server without `FMD_WEB_SECRET` (the quickstart default) failed the
  apply with a 500 after the favorites had been written, so the selected
  settings were never applied; the login is now reported as skipped and
  the rest applies. Ticked persistent site cookies, which no store
  takes, are reported as skipped instead of vanishing. The
  `modules.json` fields no mapping uses (per-site user-agent, cookie
  string, save-to path, task limits, module options) are now listed as
  not imported, as the guide promises. The downloaded-chapter history
  (`downloadedchapters.db`) now imports for every series on an installed
  site, not only for the favorites in the same upload. FMD2's ledger is
  global, and fmd-web keys it the same way (`LowerCase(module + link)`).
  The web import and the `fmd2-import fmd2-downloads` command now share
  one function that maps each row onto fmd-web's ledger key and then
  writes it. That function joins a host-relative manga link to the
  site's root URL and stores chapter links host-relative
  (`jobs/links.ts`). Before, the command wrote FMD2's host-relative keys
  as they were, and the app never read them. The command finds the
  installed sites and their root URLs the way the server does: it sweeps
  the installed lua tree (`--lua`, by default the `lua/` folder next to
  `app.db`). Rows with an absolute link import even for a site that is
  not installed. Host-relative rows of unknown sites and legacy
  website-name keys are listed with a reason. FMD2's ASCII-only
  lowercasing is kept, so non-ASCII links match the app's keys.

- **Mobile/API dry-run P1s: search pagination, duplicate downloads via
  an absolute link, the install-catalog hand-off, plus key P2s (story
  55, `tsk-fragrant-steeple-shines`)** — following `nextCursor` on `GET
  /api/search` now serves every matching row exactly once and ends: the
  server keeps the exact rows each site has served behind a short,
  fixed-size cursor, where the old cursor forgot rows behind a
  low-ranked first result and served them again (a script looped
  forever; Browse's "Show more" reached "Showing 260 of 159"), and grew
  with the number of catalogs until requests failed. A position that
  expired (30 minutes, a restart) or whose site catalog was re-installed
  answers `409` `restart_search` instead of a wrong page, and Browse
  starts over by itself. Search cursors issued before this release are a
  typed 400; start the search again. A chapter enqueued with an absolute
  link is stored host-relative, as `/api/info` lists it (FMD2
  RemoveHostFromURL: scheme, host and port removed, so `http://`,
  `www.`, upper-case and `:443` variants are the same chapter), so the
  API.md single-chapter example no longer downloads a finished chapter a
  second time into `c1.cbz`. On a phone, "Install site catalogs" from a
  search now opens Settings with its explanation banner on screen and
  focused, not scrolled off the top. Jobs created without `mangaTitle` /
  `chapterName` take them from the site's info, and a Downloads row with
  no names shows its chapter link. Following a pasted URL on a site
  whose page gave no title ("N/A") saves the installed catalog's title
  for the series instead. The OpenAPI document declares the library-file
  and cover downloads as `application/octet-stream` / `image/*`, and
  adds a `webhooks` section (every delivery body) and the `/ws` frame
  schemas (`x-websocket`). The command palette's `aria-activedescendant`
  names the selected option (axe critical), and closing the palette or a
  dialog opened from a row menu returns focus to what opened it.

- **Desktop dry-run fixes: transfer without a backlog flood, visible
  check failures, the proxy blamed for its own failures (story 53,
  `tsk-vibrant-echo-restricts`)** — *Transfer site* no longer turns the
  new site's whole backlog into "new": the transfer fetches the new
  site's chapter list and stores it as already known, so the next check
  reports 0 new and queues nothing, and only chapters the site adds
  later are announced (once). Chapters already downloaded from the old
  site stay marked downloaded on the new one when it lists the same
  chapter link (a mirror) or the same chapter title, also after several
  transfers in a row; no chapter number is ever read from a title. The
  "Clear downloaded chapter list" box still defaults to off; the dialog
  now says what the move does. If the new site cannot be reached, the
  favorite still moves and its first good check seeds the list instead.
  A favorite whose check fails now says so: the row shows when it
  failed, why in plain words, and a *Retry check* button; Attention
  lists the failing favorites (and counts them in its badge); the manual
  checks toast the failure and its cause, and a check with nothing new
  says "no new chapters". The API adds `lastCheckFailure` to a favorite
  and `checkFailures` to `GET /api/triage` (both additive). A dead
  global proxy is no longer blamed on the sites: its failures read
  "proxy unreachable", the sites are not marked down, Attention groups
  them under a new *Proxy unreachable* cause, and webhook deliveries
  that fail on the proxy are held in `app.db` (so they survive a
  restart) and redelivered at most once when it answers (up to 100
  events, 24 hours each), not dropped. Error panels speak plainly: no
  raw `upstream_error` code, no invented "HTTP 500" for DNS, connect or
  proxy failures (a 502 `upstream_error` now carries `details.cause` and
  the real `details.httpStatus` when the site answered), and the manga
  page and paste-URL errors have a *Retry* button. Download failures
  name the failing hop ("GetPageNumber failed: getaddrinfo EAI_AGAIN
  …"). Manga status no longer reads "Unknown" for the many site modules
  that call `MangaInfoStatusIfPos` with one argument: the FMD2 default
  keywords (`ongoing`, `complete`, `hiatus`, `cancel`) apply. Downloads
  lists one row per chapter: after Pause → Resume or Retry, the old
  stopped or failed row no longer stays beside the new one.

- **Module options show their captions; AVIF pages save again (story 52,
  `tsk-marshy-railroad-restricts`)** — Settings → Sites → Configure
  labels each option with the module's own caption, as FMD2 does
  ("Server preference:" for MangaKatana, not the raw key `svrpref`); the
  key shows only when a module gives no caption. `GET /api/modules`
  carries it as `options[].caption`. Checked over the whole FMD2 tree:
  all 93 options of the 60 option-declaring modules that register have a
  caption. AVIF pages (detected by their `ftyp` box, brand `avif` or
  `avis`) are saved as `.avif` again, as 0.5.x did — a deliberate
  extension beyond FMD2, which has no AVIF handler although sites in its
  tree serve AVIF (docs/COMPAT.md). FMD2's six formats are checked
  first, unchanged. ZIP/CBZ store AVIF pages, EPUB lists them as
  `image/avif`, and PDF refuses them like WebP/GIF (re-encode hint).
  Retires the 0.6.0 known issue "AVIF pages are not saved".

- **Formal phase-2 fixes: upgrade seed that never hides new chapters,
  download lane watchdog, one anti-bot solve per site and host (story
  48, `tsk-meek-flatboat-verifies`)** — a favorite carried over from
  0.4.x no longer loses its stored chapter count during the upgrade seed
  (TLA+ FavoritesPipe F18). Before, two short listings in a row, or a
  missing-chapter check in between, lowered the count, and a short page
  could still send part of the backlog to the Home inbox and the
  download queue. Now every listing is merged as known while the seed is
  pending, compared as a set of chapters like FMD2 does (list order
  never matters). The seed ends as soon as it holds the 0.4.x count,
  normally on the first check after the upgrade. From then on every new
  chapter reaches the inbox and the auto-download exactly once, on
  oldest-first and newest-first sites alike, however many appear per
  check. A seed that stays short (a site that keeps truncating, or a
  series that really lost chapters) ends after three checks. One case
  stays: if the first listing drops an old chapter while a new one
  appeared, the dropped chapter is reported once when it comes back. New
  column `known_seed_checks` (added automatically). The download lane
  has a watchdog (TLA+ JobLifecycle F6): a chapter run with no progress
  for 10 minutes (`FMD_DOWNLOAD_STALL_TIMEOUT_MS`) is aborted and
  retried, or fails as `worker_stalled` ("no progress for 600 s (lane
  watchdog)") once its attempts are spent. Before, a single hung wait
  held the job `running` and the lane slot until a restart. A stalled
  run that wakes later is fenced off and writes nothing. Anti-bot solves
  are single-flight per site across both engine threads (TLA+
  EngineState F6). When both threads hit the same challenge, one sidecar
  solve runs and the other thread reuses its cookies and user agent, but
  only for the same host: another host of the same module waits its turn
  and solves for itself, so one host's clearance is never sent to
  another. Models: `FixSeedSet` (with the new `NoLateAbsorb` check on a
  site that keeps publishing), `FixLaneDeadline` and `FixSolveLease`
  pass in bounded re-runs; the faithful configs still fail.

- **Operator dry-run fixes: durable `job.failed` (story 50,
  `tsk-marshy-chalk-indicates`)** — an open `job.failed` window is now
  stored in `app.db` (app_settings `headless.jobFailedWindows`): a
  restart, upgrade or crash inside the 15-minute window no longer loses
  the alert. The next boot re-arms it for its remaining time (or sends
  it right away if it closed while the app was down), at most once.
  `favorites.digest` `startedAt` is when the sweep's first check began
  (a one-favorite sweep reported `startedAt == endedAt`). Re-saving the
  favorites settings with an unchanged interval no longer starts a
  sweep. The boot line for an upgraded data dir's missing starter
  catalogs says it is not an error.

- **P3 sweep: logged review/audit follow-ups (story 46,
  `tsk-azure-rudder-generates`)** — the bootstrap banner no longer
  doubles its label on a failure or cancel (`Startup failed: …`, not
  `Starting up: startup failed: …`); the API docs and OpenAPI say `POST
  /api/sync/catalog/all` re-syncs the installed catalogs only; the
  runbook lists the `startup:` readiness reasons; the webhook docs say
  payloads may gain fields. First-run module validation yields to the
  event loop per file, so `/healthz` no longer stalls for seconds on a
  first boot. A title you just followed by URL reads "Followed.", not
  "Already following.". Inbox Download says "already downloaded" only
  for that 409 reason, and says a replayed held job is paused. Old
  `?cats=H-Sites` picker links select Adult.

- **Mobile + accessibility: no sideways scroll, readable contrast, one
  h1 per page, skip link, reduced motion, one-tap rows (story 28,
  `tsk-upland-pamphlet-restricts`)** — long titles and unbroken file
  names no longer widen the page on phones: search and site rows,
  Library rows, Attention errors and the Settings header actions wrap or
  truncate within 390 and 360 px (search rows were 130 px too wide).
  Dark-mode accent buttons and links pass WCAG AA: the dark accent is a
  lighter violet with dark text on buttons (was white on violet,
  4.22:1), and the dark red is lighter for the same reason (red text was
  4.09:1). Each page title is the page's one `<h1>` (the header brand is
  no longer a heading, and on phones there was none), the browser tab
  names the page ("Settings · FMD Web", the manga title, "MangaPark ·
  Browse"), and a **Skip to content** link is the first Tab stop. With
  the OS "reduce motion" setting on, overlays and scrolls no longer
  animate. On touch screens one tap on a search or site result opens the
  manga (the metadata preview moved to the row menu's **Details**), the
  cover and title of a favorite open its manga page, row menus stay
  above the bottom nav, the chapter list's **Download** bar stays pinned
  under the header, whole chapter rows are 44 px tap targets, the **Add
  by URL** field spans the screen (was 95 px) and its preview offers
  **Open manga page** before following. Accessible names now include the
  visible label (bottom-nav badges, site rows, catalog-state chips, the
  palette button, the Favorites menu's checks, the Inbox **Seen**
  button). Dimmed rows (known-broken or unreachable sites,
  de-prioritized results, dead-site Attention rows, excluded filter
  chips) are dimmed with the muted text color and a dashed outline
  instead of opacity, which had pushed their text and the "known broken"
  badge as low as 2.21:1. In the light theme, muted text, the accent and
  the red are a step darker so every token pair reaches 4.5:1 (the "from
  catalog" badge was 4.39:1). Row menus no longer hide the rest of the
  page from screen readers while open, and the command palette's group
  dividers are no longer invalid list children. A new Playwright gate
  (`web/e2e/mobile-a11y.spec.ts`, axe-core) checks every page in both
  themes at 390, 360 and 1280 px, plus every menu, dialog, sheet and
  popover while it is open, on realistic data (known-broken and
  unreachable sites, every job state, long titles). A unit gate
  (`web/test/token-contrast.test.ts`) computes every text/background
  token pair in both themes, including opacity-dimmed containers.

- **WebToons episodes list their pages; a challenged GetInfo title no
  longer shows as `N/A` (story 45, `tsk-pitchy-poncho-mines`)** — XPath
  attribute name tests now match ASCII-case-insensitively, as in FMD2's
  InternetTools (`xquery.pas:9475` `striEqual`); `name()` still reports
  the source spelling. WebToons asks for `@data-URL` on a viewer page
  that writes `data-url`, so every episode listed 0 pages; a recorded
  viewer page now yields its 8 pages, matching the FPC oracle. Oracle
  batch `corpus/fixtures/capture/attr-case-0032`; the corpus gate is
  915/915 and no other module's result changed. When GetInfo returns its
  empty-title placeholder `N/A` (for example a MangaBox site whose info
  page is a Cloudflare challenge while its chapters come from an API),
  the manga page heading and cover now show the catalog title the page
  was opened with. Modules are unchanged.

- **The file-state badges are readable in the light theme (story 62,
  `tsk-rugged-marigold-slogs`)** — on the manga page the red "missing"
  chapter badge's tint sat on the downloaded row's own tint and measured
  4.27:1 in the light theme (4.30:1 on a hovered row), below the 4.5:1
  AA floor. Every chapter brought over by the FMD2 history import shows
  it. The orange "orphan" badge (Files section and Library → Orphans; a
  file in the library folder that no download recorded, common when the
  library points at an existing FMD2 folder) measured 2.75:1. The
  "missing" tint is now lighter (`bg-destructive/10`, chapter rows and
  the Files / Library badge alike): 4.69:1 or more in the light theme
  and 5.01:1 or more in the dark theme, on plain, downloaded and hovered
  rows. The orphan text is a darker amber in the light theme (5.67:1 or
  more; the dark theme is unchanged). The token-contrast test now sweeps
  every translucent fill in `web/src` (`bg-X/NN`, vendored components
  included) with the text it carries, in both themes, on the page, card,
  popover and hover backdrops, and tint on tint inside the tinted list
  rows (downloaded chapters, new / completed search results). The
  mobile/a11y axe fixtures now show every badge state (chapter rows:
  none, downloaded, missing; Files section and Library: downloaded,
  missing, orphan) in both themes at 390, 360 and 1280 px, and so do
  the manga page's visual fixtures. Found by the v0.7.0 pre-tag audit
  (GAP 1) and the PR #46 review.

### Security

- **Settings secrets sealed at rest (story 49,
  `tsk-fallow-titanium-rushes`)** — the proxy passwords (global and per
  site), the per-site cookie strings and the webhook signing secret are
  no longer plaintext in `app.db`: they are sealed with AES-256-GCM (the
  accounts secret-box, with its own key purpose, bound to the field)
  under `FMD_WEB_SECRET` when it is set, else under a random key in
  `<dataDir>/secret.key` (0600, created the first time a secret is
  saved). Existing plaintext values are sealed in place at the first
  boot, and the old plaintext bytes are scrubbed from `app.db` and its
  WAL (backups made before the upgrade still hold them — the runbook
  says what to do). A key that no longer opens a value (a changed
  `FMD_WEB_SECRET`, a restore without `secret.key`) is logged as
  `settings_secret_unreadable`; the app boots without it, Settings shows
  it as stored but unreadable (`passState` / `secretState`:
  `sealed-unreadable`), saves keep the sealed value, and restoring the
  key brings it back. Back up `secret.key` with `app.db` (the runbook's
  data-dir table and live-backup loop list it). The secrets stay
  write-only.

- **Patched HTML parser, `npm audit` CI gate (story 50)** — The
  untrusted-HTML parser chain is lifted to `htmlparser2` 12 / `domutils`
  4.1.2 (root `overrides`), clearing the high-severity deep-nesting DoS
  advisories; the corpus stays 915/915 byte-identical, and the text-node
  merge after parsing is iterative, so a page nested 20 000 deep no
  longer overflows the stack. CI gains an `npm audit --omit=dev
  --audit-level=high` gate.

- **Bracketed IPv6 hosts are policy-checked (story 46)** — A bracketed
  IPv6 host (`http://[::1]/`) keeps its brackets, so the outbound policy
  checks it instead of a mangled URL.

- **SSO recipes: a client can no longer choose the host the auth server
  checks (story 64, `tsk-warped-melon-sings`, GAP-1 of the acceptance
  dry run)** — the Authentik snippet (`docker/caddy-auth/authentik.caddy`
  and the `docs/REVERSE-PROXY.md` copy, since 0.5.0) had
  `trusted_proxies private_ranges` in its `forward_auth`, so Caddy passed
  a LAN client's own `X-Forwarded-Host` to the outpost, which picks the
  application by it: a request naming another Authentik app the client
  can pass was authorized and reached fmd-web unauthenticated (stub
  repro: `GET /api/settings` → 200). The line is gone, and every Caddy
  SSO snippet, bundled and documented, now sets `X-Forwarded-Host`,
  `-Proto`, `-For`, `X-Original-URL` and `X-Original-Method` from the
  real request (`header_up`) on each hop to the auth server, so a global
  `trusted_proxies` cannot reopen it either. The documented Traefik
  middlewares use `trustForwardHeader: false` (was `true`), and the
  nginx `auth_request` locations overwrite the forwarded headers nginx
  would otherwise pass on, from `$host` (the documented Authelia
  location used `$http_host`, the client's raw `Host`, which an
  absolute-form request line can point at another application);
  Authentik's nginx recipe is now spelled out.
  `docs/REVERSE-PROXY.md` gains "Forwarded headers and the auth server"
  (an edge in front: trust its exact address only). New
  `server/test/docker/sso-forwarded-headers.test.ts` checks every recipe
  and, with Caddy 2.11.9 and nginx (now installed in the CI gates job),
  replays the spoofs against a stub outpost. **Users of the Authentik recipe must
  update their Caddyfile** (`docs/RELEASE-NOTES.md`, 0.7.0 upgrade
  notes).

### Known issues

The full list, each item re-checked on the release candidate, is in
`docs/RELEASE-NOTES.md` (0.7.0, Known issues). These are the ones this
release's own entries introduced:

- **XPath differences left (story 47).** `node-name()`, and `name()`
  over JSON values, still differ from FMD2.

- **Upgrade-seed residuals (story 48, TLA+ FavoritesPipe F18b).** If the
  first listing after a 0.4.x upgrade drops an old chapter while a new
  one appeared, the dropped chapter is reported once when it comes back.
  A truncated first listing while chapters are being published can seed
  up to the shortfall of those chapters within the three seed checks.

- **Old backups still hold plaintext secrets (story 49).** Sealing
  scrubs `app.db` and its WAL, but a backup taken before the upgrade
  keeps the plaintext proxy passwords, cookie strings and webhook
  secret. Losing `secret.key` (or changing `FMD_WEB_SECRET`) makes the
  sealed values unreadable (`settings_secret_unreadable`) until the key
  is back.

- **Held webhook deliveries are bounded (story 53).** Only deliveries
  that fail on a dead proxy are held, at most 100 events and 24 hours
  each (oldest dropped first); a delivery whose receiver itself fails is
  still dropped after its 3 attempts, and a crash during a redelivery
  attempt can lose that one event (never send it twice).

## [0.6.0] — 2026-12-29

"Set and forget": durability, operability and outbound hardening on top
of 0.5.0 (`v0.5.0..` → main `aef737b`, PRs #5, #7, #8, #10, #11, #13,
#14, #15, #16, #18, #20, #21, #22). Upgrade steps and the full known
issues list are in `docs/RELEASE-NOTES.md` (0.6.0). The entries below are
grouped by kind. An entry that covered several kinds is split along its
own sentences, and every part keeps its story reference: story 35 (v0.5
audit follow-ups) and story 38 (v0.5.0 audit follow-ups, P3).

### Added

- **Headless observability: new chapters and failed downloads reach the
  operator without the UI (story 23, `tsk-smooth-honeycomb-restricts`)** —
  two new webhook events, each behind its own toggle (both default on):
  `chapter.new`, one per favorites check that found new chapters, listing
  them (sent when they enter the inbox, so each chapter is announced
  once), and `job.failed`, terminal download failures grouped per site in
  a 15-minute window. A dead site failing 40 chapters sends one
  notification, not 40. Every terminal download failure also writes one
  structured log line (`event: "job_failed"`) with its cause; before,
  download failures were never logged. Both events are also published on
  `/ws` as `notice` frames with the same payload. `GET /api/inbox` now
  pages: `limit` + `cursor`, with a stable keyset `nextCursor` (no
  `limit` serves the whole view, as before). docs/API.md documents both
  events with examples and a signature-verification snippet. Still one
  webhook and no channel adapters. Settings → Webhook now has a switch
  for each of the five event classes (before, the toggles could only be
  changed through the API).

  **Upgrade note:** if you already have a webhook configured, it starts
  receiving `chapter.new` and `job.failed` right after the upgrade (a
  stored config without these toggles reads them as on). To turn them off,
  untick "New chapters found by a check" and/or "Download failures,
  grouped per site" in Settings → Webhook and save. Over the API, send
  `PUT /api/settings/webhook` with `"events": {"chapterNew": false,
  "jobFailed": false, …}`.

  (Its known limitation is under Known issues below.)

- **PR CI builds the image and runs the compose stack (story 35,
  `tsk-pristine-pamphlet-endures`)** — `ci.yml` gains a `docker` job on
  the VM: it builds `docker/Dockerfile`, waits for the image's own
  HEALTHCHECK, checks `/healthz` and the in-image SPA, then runs
  `scripts/e2e.sh --mode compose --phase3` (compose-check STRICT with the
  real docker CLI + the full offline e2e through Caddy). The pin
  freshness check is advisory on pull requests and strict on main
  pushes (`COMPOSE_CHECK_PIN_FRESHNESS`). An offline test keeps the
  FMD_AUTH value lists in the docs, the Caddyfile and the snippets in
  agreement.

- **Formal re-verification of the favorites pipe and the catalog sync on
  the 0.5.0 code (story 31, `tsk-secluded-orange-pearls`)** — the
  FavoritesPipe and SyncInstall TLA+ models now state the fixes as they
  shipped in 0.5.0 (stories 02, 03, 08, 12, 15, 16, 34), and every config
  deferred for CPU budget has a recorded result in `tla/FavoritesPipe/`,
  `tla/SyncInstall/` and the `tla/README.md` index. The shipped favorites
  pipe passes its liveness checks (every enabled favorite keeps being
  checked; queued auto-downloads are delivered) and every safety property
  except the known open F9 (a crash between finalize and `done`
  downloads the chapter again) and the upgrade case below. The proposed
  F9 fix is corrected: skipping a job "already in the ledger" would skip
  every auto-download.
  New, not fixed here: the favorites digest webhook is never sent while a
  sweep takes longer than the check interval, and check-missing can fetch
  alongside a scheduled check of the same favorite. The first check after
  a 0.4.x upgrade can still flood part of the backlog when that check gets
  a truncated chapter list. For the catalog sync only the catalog and
  bootstrap fixes were checked, not the module-tree fixes. The large
  two-catalog config ran as a bounded check: it covers a crash and a
  network failure separately, not together in one run. The TLC run
  scripts now keep their state under `/tmp/opencode`, refuse a disk that
  is more than 75% full, and stop a run past 1 GB of state. No product code changes.
  F9, F13 and F17 are fixed in the code by story 39 (PR #20, merge `4354993`);
  these model results are for the 0.5.0 code and were not re-run.

### Changed

- **Portable data dir (story 22, `tsk-quixotic-tornado-weeds`)** —
  library rows store paths relative to `<dataDir>/library`. A cold
  copy of the data dir booted at another path now serves every file,
  rescans clean, and puts new chapters in the existing series folder.
  Before, files returned 403, the rescan showed them missing, and new
  chapters went to a `<title> [<moduleId>]` duplicate (validated F11,
  NEW-4). A v0.5 db converts on first boot in one transaction. A row
  from a previous location converts only when the disk proves the move
  for that row (size and mtime); anything unproven or ambiguous keeps its
  absolute path and shows up in the rescan. No file is moved, and every
  delete is realpath-clamped to the current library root. On a same-host
  restore, move the original data dir away before the copy's first boot. Delete job + data also works for
  jobs that finished before a move, and reports why when it removes
  nothing (`dataNotDeletedReason`, also shown on the Downloads page). **The conversion is one-way: v0.5
  cannot read a converted data dir. Take a cold copy before upgrading;
  that copy is your rollback.** The docs/runbook.md backup/restore
  section covers what is and isn't in the data dir, the cold copy (the
  whole dir, `-wal` included, only after the process exits), and the
  upgrade/rollback procedure.

- **Engine fidelity: MaxConnectionLimit, typed failure causes, `blocked`
  availability, chapter cancel + deadlines (story 25,
  `tsk-basic-sitar-hauls`)** — (1) A module's `MaxConnectionLimit` is
  now applied the way FMD2 applies it: one connection queue per module
  (`THTTPQueue`, httpsendthread.pas:413-437; WebsiteModules.pas:309,358)
  that every request of the module takes a slot of — the engine
  workers' module requests and every running chapter's image downloads
  alike — so a module that declares N never has more than N requests
  open (17 FMD2 modules declare one; it used to be parsed and ignored,
  tla/EngineState F11). The per-chapter thread count follows
  `TTaskThread.GetCurrentLimit` (uDownloadsManager.pas:869-880). (2)
  Failed jobs carry a typed `failureCause` (`module_error` | `network` |
  `antibot` | `engine` | `storage` | `policy`), set where the failure
  happens (the module's last HTTP hop, the image fetch, the engine thread,
  the disk); triage groups by it and falls back to the error text only for
  rows recorded before the new `job.failure_cause` column. `policy` is a
  request this server's own outbound policy refused before sending it
  (host not in `FMD_HTTP_ALLOW_HOSTS`, a private address, a proxy host not
  on the list): on a module request it is no longer filed as "Site
  support broken", on a page image no longer as an engine bug; both land
  in "fmd-web faults", whose text now names the proxy and allowed-hosts
  settings. (3) Site
  availability gains `blocked`: an anti-bot challenge page (403/429/503 +
  text/html + cloudflare/ddos-guard) records the site as alive-but-
  blocked instead of `unreachable` — on downloads, GetInfo and the manual
  Check. The `site_availability` table is migrated in place (old
  anti-bot rows become `blocked`). The UI dims blocked sites and explains
  them; it never hides them (Hide unavailable hides dead sites only) and
  never gates on them. API note: `availability.status` gains the value
  `blocked` and jobs gain `failureCause` — additive, but a client that
  switches exhaustively on `availability.status` must handle the new value
  (docs/API.md, "Additive enum values"). (4) Cancelling a chapter now reaches the engine
  worker: no further module request is sent once the in-flight one
  returns, queued calls never run, and every chapter op has a deadline
  (armed when the worker starts it), after which it is abandoned with
  cause `engine` (tla/EngineState F10). A chapter whose session setup
  passes its deadline no longer leaves the session alive on the engine
  worker. A worker that dies holding connection slots has them reclaimed.
  (Its known limit is under Known issues below.)

- **Workflow polish: one vocabulary, actionable Inbox/Attention, honest
  first run, SFW starters (story 29, `tsk-visioned-sturgeon-supports`)** —
  the UI now uses one word per concept: **Follow / Following / Unfollow**
  (was *Add to favorites* / *In favorites* / *Remove favorite*; the page is
  still called Favorites), **Download** (was *Enqueue*), and **Adult** for
  FMD2's adult categories (was *H-Sites* / *H / adult*; FMD2's two adult ids
  are one Adult group in the site picker and in Settings → Sites, and its
  Enable/Disable all covers both). The existing vocabulary gate
  (`web/test/site-vocabulary-gate.test.ts`) enforces these pairs. The
  Attention tab shows a badge with the failed-download count. Inbox rows
  get a **Download** action, and the title link carries the series name.
  A favorite's **N new** badge counts its unseen Inbox arrivals, so
  **Caught up** clears it (it used to keep showing e.g. "1219 new"). A
  search made during the first-run bootstrap says **Still setting up**
  instead of "No entries" and runs again by itself once the server is
  ready; the server's 30 s `/api/search` cache no longer serves an answer
  computed before a catalog install, removal, module sync or the end of
  the bootstrap. Downloads started from a manga page always carry the series
  title, and Attention rows whose job had none fall back to the followed
  series' title instead of "Unknown title". The default starter catalogs
  (bootstrap and onboarding) are now MangaKatana, MangaKakalot and
  MangaNato: no adult catalog by default (Hentai2Read is gone), and adult
  catalogs stay installable from Settings → Sites.

- **`web/dist-web` is a build output (story 35,
  `tsk-pristine-pamphlet-endures`)** — `web/dist-web` is no longer
  committed — it went stale on main repeatedly and every consumer
  already builds it (Dockerfile build stage, `scripts/e2e.sh`, the
  process-mode quickstart); a process-mode start without the SPA build
  logs `WARNING: no SPA bundle at …`.

- **Shutdown fits docker's stop grace (story 38,
  `tsk-fierce-igloo-seizes`).** `docker/compose.yml` now sets
  `stop_grace_period: 30s` on `app`. Docker's default is 10 s, and the
  SIGTERM drain is bounded at 25 s, so a long drain was SIGKILLed. With
  plain `docker run`, pass `--stop-timeout 30` (README).

- **The docs quote Caddy's real startup errors (story 38).** A bad `FMD_AUTH`
  gives a different message depending on the value: `File to import
  not found`, `Could not import …/: is a directory` or `Glob pattern
  may only contain one wildcard`. `docs/REVERSE-PROXY.md` now lists
  each case, checked against Caddy 2.11.9.

- **Concatenated strings are a lint error in `web/src` (story 38)**
  (`prefer-template`, `no-useless-concat`). Copy split across `+`
  could hide words from the vocabulary gate.

- **Release (story 38):** the image job fails if the `FMD_WEB_VERSION` or
  `FMD_WEB_REVISION` build arg is empty, so a release can never ship
  a `local`-labelled image. The runbook explains why a
  `workflow_dispatch` re-run of a tag older than
  `scripts/release/version-check.ts` fails at preflight, and how to
  re-release such a tag.

- **CI actions on Node 24 (story 42, `tsk-retro-porcupine-tramps`;
  0.5.0 post-audit P3-3).** GitHub is retiring the Node 20 action
  runtime, and every run annotated the old majors. All workflows now use
  `actions/checkout@v7`, `actions/setup-node@v7`,
  `actions/upload-artifact@v7`, `actions/download-artifact@v8`,
  `docker/login-action@v4` and `docker/build-push-action@v7`, each
  `runs.using: node24` (`anchore/sbom-action@v0` already was). They stay
  pinned by major tag, as before. A release test fails on an older major
  or on a new, unchecked action.

- **Release prep: version 0.6.0, CHANGELOG cut, upgrade notes (story 42,
  `tsk-retro-porcupine-tramps`)** — root `package.json`, the four
  workspace mirrors, `package-lock.json` and the OpenAPI snapshot's
  `info.version` read 0.6.0. This section was cut from [Unreleased] and
  grouped by kind. `docs/RELEASE-NOTES.md` gains the 0.6.0 notes:
  upgrading from 0.5.0, what changed, and the known issues, each one
  re-checked on `aef737b`.

### Fixed

- **Fixed: module options — every combobox item, and the stored value
  reaches the module; the release gate's non-root check (story 44,
  `tsk-noble-factory-scores`; v0.6.0-rc1 post-tag audit P2-1/P2-2)**
  - **Combobox items split on line breaks, like FMD2.** FMD2 assigns a
    combobox's items with `Items.Text := AItems`
    (`frmWebsiteOptionCustom.pas:411`), which splits on CR, LF and CRLF;
    modules build them with `'\n'` / `'\r\n'`. fmd-web split on commas,
    so every combobox of the 16 modules that register one (MangaPlus also
    declares one but does not load) collapsed to a single item (MangaKatana's server choice offered only
    "Server 1\nServer 2\nServer 3", and a PUT of `svrpref: 1` was a 400),
    and Kagane's items, which contain commas, were cut apart. This was in
    0.5.0 too. A full-tree test pins all 19 comboboxes.
  - **A stored option value reaches `MODULE.GetOption`.** FMD2's
    `GetOption` returns the value the user set
    (`LuaWebsiteModules.pas:921-950`). fmd-web stored the value from
    `PUT /api/modules/:id` and showed it, but every engine path (info,
    live-scrape walk, download, login) still read the `AddOption*`
    default, so no module option had any effect. Now the stored value is
    used; a value that no longer fits the option (wrong type, combobox
    index out of range) falls back to the default. Together these make
    MangaKatana's Server 2 selectable and used (verified live: page list
    and image 200). Upgrade note: module option values saved under 0.5.x
    were stored but ignored; they now take effect.
  - **A fresh install defaults MangaKatana to Server 2.** MangaKatana's
    default "Server 1" image CDN answers 403 (an nginx Referer check;
    FMD2 sends no Referer). The first-run bootstrap seeds `svrpref` = 1
    (Server 2) into the same module-settings store the Settings →
    Sites → Configure editor writes (persisted in app.db), so it shows
    there and can be changed. It is a user setting, not a module edit,
    and no Referer is added. Only a fresh data dir's first run seeds it
    (a value the user already stored is kept); a data dir upgraded from
    0.5.x keeps Server 1 and needs the manual switch. Live check on
    2026-12-29 (fresh data dir, the seeded default, with the page-save
    fix below): MangaKatana "Romance Dawn" chapter 1 downloaded to a
    `.cbz` with ComicInfo.xml and 50 JPEG pages (7.3 MB, archive test
    clean).
  - **Saved pages are named by their bytes, like FMD2.** FMD2 picks a
    page's file extension from the image data (`SaveImageStreamToFile` →
    `GetImageStreamExt`, uBaseUnit.pas:2411 / ImgInfos.pas: JPEG, PNG,
    WebP, GIF, BMP, TIFF signatures, first match wins; no match = the
    save fails). fmd-web used the response Content-Type and failed every
    page that was not served as `image/*` — MangaKatana's Server 2
    serves its JPEGs as `application/octet-stream`, so every page failed
    "save failed" (since 0.1.0). Now the bytes decide; a response that
    is no image fails with "not an image: …" instead of "save failed".
    AVIF has no FMD2 handler, so a page served as AVIF is no longer
    saved (FMD2 does not save it either). The cover proxy accepts an
    `application/octet-stream` cover whose bytes are an image. A
    download attempt also publishes its page count before the first
    image and moves its progress on every failed page, so a retry whose
    pages fail no longer sits at "prepare 0/0".
  - **The process twin's non-root check is numeric.** `scripts/e2e.sh`
    compared the space-padded `ps -o uid=` output with `"0"`, so a root
    server passed and the gates log printed `server uid=    0
    (non-root)`. Both legs now go through `scripts/lib/non-root.sh`
    (trimmed, numeric, fails on `0`, `   0`, `00` and on non-numeric
    output). When the gate runs as root (the CI gates container), the
    process twin now drops the app to an unprivileged user (`node`, else
    `nobody`) with `setpriv`, so the check asserts what it claims. The
    shipped image was not affected (`USER node`).

- **Fixed: starter catalogs install on a fresh data dir only (story 43,
  `tsk-modest-octave-tints`; v0.6.0 pre-tag audit GAP 1)** — the first
  boot on a 0.5.0 data dir installed the new starter catalogs
  (MangaKatana, MangaKakalot, MangaNato, about 38 MB from FMD2-DB), and
  with FMD2-DB unreachable `/readyz` stayed 503 indefinitely under a
  "First-run bootstrap running" banner. The bootstrap now records its
  first run in `<data dir>/bootstrap-state.json`: a genuinely empty data
  dir installs the configured starters (an interrupted first bootstrap
  still retries them, on the next attempt or boot); any data dir that
  already holds modules or catalogs — every 0.5.0 one — is recorded as
  bootstrapped and never auto-installs a configured catalog again,
  including after a defaults-list or `FMD_BOOTSTRAP_CATALOGS` change. An
  upgraded instance is ready without FMD2-DB. "Sync all catalogs"
  refreshes installed catalogs only. A restart's `/readyz` reason reads
  `startup: …` and the banner "Starting up" (only a first run says
  "First-run bootstrap running"). Install new starters from Settings →
  Sites. Also from the audit: a job whose hook was refused by the
  outbound policy now says so in its error, not just "GetPageNumber
  failed".

- **Docs/UI follow-up to story 43 (PR #25 review notes)** — the runbook
  lists `bootstrap-state.json` (and the transient `.sync-*` /
  `.lua.previous-*` dirs) in "What is in the data dir" and the live-backup
  loop, and says a restore without it is fail-safe (re-adopted); the
  `FMD_BOOTSTRAP_DISABLE` procedure notes that unprovisioned catalogs are
  no longer installed after the first run; a new RELEASE-NOTES known
  issue covers an interrupted 0.5.0 first run being adopted. The banner
  no longer repeats "bootstrap:" ("First-run bootstrap running:
  modules…"), and a search made during a restart says "The server is
  starting up (checking the installed catalogs)" instead of "First-run
  setup is setting up the starter catalogs". The runbook also says that a
  lost catalog is reinstalled from Settings → Sites or
  `POST /api/sync/catalog/<ID>`: only an empty data dir's first run
  installs catalogs by itself.

- **Fixed: cross-PR integration follow-ups — outbound refusals typed
  as `policy`, `failureCause` on `job.failed` (story 41,
  `tsk-basic-garden-rambles`)** — a module request refused because its
  hostname resolved to a private address, or because its target was a
  private IP literal in a non-dotted spelling (`http://167772161/`),
  was recorded as failure cause `network` instead of `policy`: the
  engine transport worker's two story-24 refusal points did not set the
  story-25 `refused` flag. Both do now, so triage files them as a
  configuration problem (page images and covers already did). The
  `job.failed` webhook / WS notice now carries the typed source: each
  sample has `failureCause` and the window counts them in
  `failureCauses` (beside `failureKinds`); the structured `job_failed`
  log line carries `failureCause` too. Rows without a recorded cause
  omit it. The runbook's sidecar firewall example gains the four
  PR #8 review fixes: ICMPv6 neighbour discovery exceptions, `BRIDGE`
  set in the IPv6 block, an optional LAN/host proxy exception
  (`PROXY`/`PROXY6`) and the LAN's IPv6 GUA prefix (`LAN6`).

- **Fixed: MangaKatana chapters list their pages (story 36,
  `tsk-subtle-reservoir-ambles`).** MangaKatana, a default starter site,
  lists a chapter's pages as a single-quoted JavaScript array with a
  trailing comma (`var thzq=['…','…',];`) and hands it to `json()`.
  FMD2's `json()` parses liberally (InternetTools `DefaultJSONParser`,
  `xquery.pas:8410`; `fastjsonscanner.pas:248-252` rejects `'` only in
  strict mode). The engine used `JSON.parse`, so the expression failed and
  every MangaKatana chapter downloaded zero pages. `json()` and
  `parse-json()` now go through a port of the InternetTools JSON reader
  (`server/src/engine/shims/internettools-json.ts`). `json()` is liberal:
  it accepts single quotes, trailing commas, unquoted keys, several
  top-level items, NaN/INF and case-insensitive literals. `parse-json()`
  stays strict. In both, the first duplicate key wins, keys keep their
  order, and numbers print in XPath canonical form. Truth was captured by
  the FPC oracle (`fmd_capture`): a recorded MangaKatana chapter page
  joins the seed corpus (914/914), and the 162-case batch
  `corpus/fixtures/capture/json-liberal-0031` pins both functions. The
  page list resolves live (50 pages), but on the module's default image
  server the images still fail: MangaKatana's "Server 1" CDN now answers
  403 to a request without a Referer, and FMD2 sends none either (site
  drift). Fresh installs now default the site to Server 2; upgraded data
  dirs switch by hand (story 44 below; RELEASE-NOTES known issues).

- **Fixed: favorites pipeline gaps found by the formal re-verification
  (story 39, `tsk-pristine-snorkel-drills`)** — three real gaps the
  TLA+ FavoritesPipe model found (story 31), plus a test flake:
  - **F9, no re-download after a crash.** If the server stopped after
    a chapter's file was finalized and recorded but before its job was
    marked done, the recovered job downloaded the chapter again. The
    lane now checks, before any traffic, for a library file recorded
    after the job was created that is still on disk. If it finds one,
    it marks the job done without downloading, re-applies the idempotent
    ledger write, and records the file path and the real page count on
    the job. A file that was lost in the crash is downloaded again. The
    check never uses the ledger, because the engine writes it at enqueue
    time (F16). An explicit redownload is unaffected: the file it
    replaces is older than its job.
  - **F13, the digest no longer starves.** `favorites.digest` was sent
    only when the scheduler went idle. With more favorites than one
    interval can check (for example 1,000 favorites at the 1 h default),
    it was never sent. A sweep still ends when the scheduler goes idle,
    and now it also ends when a favorite already checked in this sweep
    is due again. A scheduler that stays busy sends a digest about once
    per interval, at least once per full round of checks, and never one
    per check. Sweeps shorter than the check interval send exactly the
    digests they sent before.
  - **F17, a truncated first check no longer floods.** On a favorite
    from before 0.5, the first check after the upgrade seeds the
    known-chapter list. If that check got a truncated but parseable
    list, only part of the backlog was seeded, and the rest showed up
    as new at the next check. If the list is shorter than the chapter
    count 0.4.x stored, the links are merged and the seed stays pending,
    so the next check seeds again. Each check stores its count, so a
    series that really lost chapters clears the marker on the next
    listing that agrees. An empty list leaves the stored count alone.
    The log says when a seed is still pending. (Its known cost is under
    Known issues below.)
  - **Flake: hover-card timer after teardown.** A row click is a
    pointer-enter plus a focus. Radix HoverCard scheduled two open
    timers but kept only the second one's id, so the first was never
    cleared. In the app, the card could open after the pointer had left.
    In CI, the timer fired after `web/test/all-sites-search.test.tsx`
    had torn down jsdom (`window is not defined`). The shared
    `ui/hover-card.tsx` wrapper now lets one open request through per
    approach (this is PR #19's approach). The request ends when the
    pointer leaves, focus moves away, or the card opens or closes, so a
    card dismissed with Escape still reopens on hover. That test file
    also gained a guard that fails any test leaving a hover-card timer
    pending.

- **Fixed: API correctness — truthful OpenAPI ids, pagination to the end,
  4xx for client errors, truthful sync status, served spec (story 27,
  `tsk-weathered-tanker-upholds`)** — the running app now serves its
  OpenAPI document at `GET /api/openapi.json` (new, additive; equal to the
  committed snapshot except `info.version`). Path ids are declared with
  the schema each route parses: job and library ids are decimal strings
  and a favorite id is any non-empty `LowerCase(ModuleID+Link)`. Before,
  every `{id}` claimed 32-hex, so real ids failed the spec. `GET
  /api/library` now returns `nextCursor` on every non-last page; before,
  scripts and the Library page stopped after the first 50 files. The
  `filter=missing` cursor also no longer skips a row. `GET
  /api/catalog/:id/latest` and `/title` accept the `?cursor=` they hand
  out (it wins over `page`). Before, they served page 1 again, so a
  script following the cursor looped forever. **Behaviour changes
  (status codes only; the bodies and the 200 shapes are unchanged):**
  malformed JSON, an empty JSON body, an unsupported `Content-Type` or a
  JSON body over the 1 MiB limit is `400 bad_request` with
  `details.reason` set to the parser's `FST_*` code (was `500
  internal_error`). An oversized body gets the same 400 as an FMD2
  import file over its 100 MB cap; the API never answers 413. Every
  `POST`/`PUT`/`DELETE` in the OpenAPI document now declares that 400. A failed sync is no longer
  `200 {"ok":true}`: `POST /api/sync/catalog/:id` answers 404 `not_found`
  (`details.reason: "no_catalog"`) when FMD2-DB has no catalog for the
  site, and 502 `upstream_error` for any other failure, with the outcome
  in `details.result`. `POST /api/sync/catalog/all` answers 502 when any
  catalog failed, with every outcome in `details.results`. A module sync
  whose fetch throws is 502 (was 500). The SPA reads the outcome from the
  error, so the browse and onboarding install flows behave as before.
  The new `server/test/api/openapi-contract.test.ts` runs the real
  runtime and checks real responses and real job, library, favorite and
  module ids against the served spec with ajv. It also walks every
  listing to the end, sends a malformed and an oversized body to every
  `POST`/`PUT`/`DELETE` and runs a strict openapi-typescript generation,
  so spec/server drift fails CI. "Sync all" toasts keep the failed count
  ("2 of 5 catalog(s) failed to sync"). Sync calls still block until they finish
  (progress streams over `/ws`). Every cursor listing now ends the same
  way: `GET /api/inbox` (its paging is new in this release) leaves
  `nextCursor` out on its last page like jobs, library and catalog,
  instead of sending `null`. See `docs/API.md`.

- **V8 wasm crash mitigated in the server and in the test gate (story
  40, `tsk-amber-parsley-refrains`)**. On Node 24 x64, a process running
  wasmoon could abort with `Check failed: jit_page.has_value()` or abseil
  `Mutex corrupt` (nodejs/node#67556). In CI, 5 of 73 gate runs on
  2026-12-28 died inside `module-cookies.e2e.test.ts` with no failing
  assertion. The production server builds a new Lua engine per module
  call, the same pattern, so a busy server could crash and restart
  mid-download. All three stack paths enter through wasm→JS wrapper
  tier-up, which then frees dead wasm code. The server now sets
  `--wasm-wrapper-tiering-budget=2147483647` at startup (via
  `v8.setFlagsFromString`, since NODE_OPTIONS rejects it) and logs
  `fmd: v8: wasm-wrapper-tiering-budget=2147483647`. Vitest forks get the
  same flag. In a 600-run amd64 repro the crash count went from 8 to 0
  (Fisher one-sided p ≈ 0.0038). Cost: about 10% on wasm↔JS calls only;
  pure Lua is unaffected. No retry was added. docs/runbook.md has the
  census, the exit criterion and the production setting.

- **On a restart, the log no longer says "first-run bootstrap" (story
  38).** The
  download-lane hold line and the `/api/info` 503 say `startup
  bootstrap still loading the installed modules` when the lua tree is
  already installed.

- **No "No entries" flash while a search re-runs (story 38).** An empty result
  list that is being fetched again (for example when the first-run
  bootstrap finishes, or after an install) now shows the loading
  state, on search home, all-sites search and site browse.

- **SIGTERM during boot is handled promptly (story 38).** The startup module
  registry sweep blocked the event loop for its whole run (~3.6 s for
  454 modules on a 4-vCPU arm64 host), so `/healthz` stalled and a
  SIGTERM during boot took ~3 s to act. The sweep now yields between
  module files: SIGTERM during the sweep exits in ~30-50 ms, and the
  slowest `/healthz` during boot is ~350 ms. The ~9 s the rc1 audit saw
  after `exiting 0` was the sandbox init reaping an orphaned zombie,
  not the app.

- **The drain closes HTTP and WebSocket connections before it
  flushes (story 38).** Behind a reverse proxy the drain could exit while the
  proxy still held a socket, so `drain: stopped accepting connections`
  never printed (main CI run 52385075544), and requests still in flight
  ran against closed stores. Now the listener closes first and idle
  keep-alive sockets are closed. Requests in flight and closing
  WebSockets get 5 s. Then every socket still open is destroyed and
  logged with its count, including WebSocket peers that never answer
  the close frame. The flush always runs within ~5.5 s of SIGTERM.

- **USER-GUIDE quickstart matches the shipped stack (story 42,
  `tsk-retro-porcupine-tramps`; 0.5.0 post-audit P2-1).** The guide said
  `docker compose -f docker/compose.yml up --build` serves
  `http://localhost:3000`. Since 0.5.0 the compose stack publishes only
  the bundled Caddy proxy, on `127.0.0.1:8080`, so `:3000` answered
  nothing. Its no-Docker snippet also left out `FMD_HTTP_ALLOW_HOSTS='*'`,
  which the process twin needs for any live site call. Both are fixed,
  and the snippet as written boots to a working search.

### Security

- **Security: outbound hardening II — DNS-resolved private addresses,
  platform sync and FlareSolverr through the policy
  (story 24, `tsk-ethereal-spangle-mows`)** — under
  `FMD_HTTP_ALLOW_HOSTS=*` a public-looking hostname whose DNS answer
  was 127.0.0.1, 10.x, 169.254.169.254, ::1 or fc00:: passed the
  literal-only SSRF guard and connected (PR #1 review note). Module HTTP
  (the engine transport worker) and page-image/cover fetches now resolve
  once at connect time, range-check EVERY address of the answer (A and
  AAAA; one private address refuses the whole name) and dial only the
  checked address, so a rebinding DNS answer cannot reach the private
  network (`server/src/engine/shims/private-address.ts`). Private IP
  literals are also refused in every WHATWG spelling (`http://167772161/`,
  `0xa9.254.169.254`, `::ffff:a9fe:a9fe`), and the range table adds
  CGNAT, multicast, reserved, IPv4-mapped and IPv4-compatible (::/96)
  IPv6. Unchanged by design: `localhost` and 127/8 / `::1` IP literals
  reach loopback, and a host or CIDR named exactly in the allow-list may
  resolve privately; `*` never admits a private address. Loopback is
  decided on the parsed address: a DNS name that only starts with
  `127.` (`127.0.0.1.nip.io`) gets no exemption under `*` or a narrow
  list. Every URL handed to the FlareSolverr sidecar now passes the
  same policy (allow-list, literal and resolved-address checks) before
  it is sent, proxy or not; on that path `localhost` names and loopback
  answers are always refused, and single-label (compose service) names
  need an exact allow-list entry. The sidecar's own DNS and in-browser
  redirects stay outside the check (runbook: how to contain it). SOCKS proxies on page
  images and covers resolve names at the proxy (socks5h / socks4a). The GitHub module-tree sync and the FMD2-DB catalog sync now
  use the global proxy and fail closed: with a dead proxy they fail with
  `proxy request failed via …` and nothing goes direct (story 07
  follow-up). The FlareSolverr sidecar gets the module's effective proxy
  on every solve (`request.get` `proxy`). FlareSolverr cannot
  authenticate to a proxy there, so solves with proxy credentials are
  refused rather than sent without the proxy. `docker/compose.yml` no
  longer publishes FlareSolverr's port 8191 on the host (story 20
  follow-up). It is an unauthenticated fetch-anything API and is now
  reachable only on the compose network.

- **Engine redirects keep credentials on-site (story 35,
  `tsk-pristine-pamphlet-endures`)** — a module
  request redirected to a different registrable domain now goes out
  without the module's cookies and without a module-written `Cookie` or
  `Authorization` header, for that hop and the rest of the chain;
  same-site redirects (`www.a` → `img.a`, http → https) are unchanged.
  FMD2 forwards them to any redirect target (synapse's name-only
  `Cookies` list + `Headers.Assign(HTTPHeader)` per hop); the deviation
  and its citations are in `docs/COMPAT.md` (HTTP shim divergences). The
  registrable-domain helper is shared with the cover proxy (IP literals
  are now their own site there too).

- **Webhook deliveries use the global proxy (story 38,
  `tsk-fierce-igloo-seizes`).** They used to connect
  directly even when a proxy was set. A dead proxy now fails the
  delivery with `proxy request failed via …`, and nothing is sent
  directly. The module allow-list does not apply to the webhook URL
  (it is operator configuration).
  **Upgrade note (webhook):** with a global proxy set, a LAN webhook
  receiver must now be reachable from that proxy.

- **Release workflow: no expression injection through the
  `workflow_dispatch` tag (story 42, `tsk-retro-porcupine-tramps`;
  0.5.0 post-audit P3-4).** The image job pasted `${{ inputs.tag }}`
  straight into a shell script, so a crafted tag ran as code with
  `packages: write`. Untrusted values now reach the shell only through
  `env:` and are quoted. The preflight's first step refuses any tag that
  is not `vX.Y.Z[-pre]`, and every later job needs the preflight.
  `gates.yml` passes its `keep-going` input the same way. A release test
  fails on any `${{ inputs.* }}`, `${{ github.event.* }}` or
  `${{ github.head_ref }}` inside a `run:` block in `.github/workflows`.

### Known issues

The full list, each item re-checked on `aef737b`, is in
`docs/RELEASE-NOTES.md` (0.6.0, Known issues). These are the ones this
release's own entries introduced:

- **`job.failed` window at shutdown (story 23).** A `job.failed` window that is still open when the
  app shuts down is dropped without being sent. This is the same accepted
  loss as `failure.digest`. The failed jobs stay in Downloads and in
  `GET /api/jobs?state=failed`, and each one already wrote its
  `job_failed` log line.
- **A connection wait holds an engine thread (story 25).** A module request
  waiting for a free connection holds the
  engine thread it runs on, so with a low limit other sites' info and
  search requests can wait behind it (the module's Lua HTTP calls are
  synchronous).
- **A chapter released during a pending seed is absorbed (story 39).** A
  chapter released while a seed is pending is absorbed into the seed, so it
  is not announced in the inbox and not auto-downloaded.
- **Check-missing is not single-flighted (story 31, FavoritesPipe F14,
  benign).** A manual missing-chapter check can fetch alongside a
  scheduled check of the same favorite.
- **Starter sites (story 44).** A data dir upgraded from 0.5.x keeps
  MangaKatana on Server 1, whose CDN answers 403: switch it to Server 2
  (Settings → Sites → MangaKatana → Configure); fresh installs default to
  Server 2. MangaKakalot and MangaNato chapter pages answered a Cloudflare
  challenge in the release checks (search and chapter lists work), so
  their downloads are unverified and may fail with the `antibot` cause.
  Details in RELEASE-NOTES.

## [0.5.0] — 2026-12-28

- **Fixed: release candidates can publish (story 37,
  `tsk-profound-songbird-thirsts`)** — the `v0.5.0-rc1` tag passed every
  gate, but the image build then refused it: it required the tag
  version (`0.5.0-rc1`) to equal `package.json` (`0.5.0`) exactly, so
  no release-candidate tag could ever publish. Nothing was published.
  Changes in the release pipeline:
  - The version check compares the tag's core version.
    `vX.Y.Z-rcN` builds on `package.json` `X.Y.Z`, and a different core
    version (`v0.5.1-rc1` on 0.5.0) still fails. A release candidate
    gets its exact image tag only (no `vX.Y` alias, never `latest`) and
    is a GitHub prerelease. Its image label reads `0.5.0-rcN`, while
    `/healthz` reads `0.5.0`.
  - A release candidate's GitHub Release body is the CHANGELOG section
    of its core version (`[0.5.0]`), not the generic fallback text.
  - The check now runs first. A new `preflight` job runs
    `scripts/release/version-check.ts` on plain node in seconds, before
    the ~11 min gate battery, and the Docker build stage runs the same
    script before `npm ci`. You can run it locally before tagging.
  - Images carry the `org.opencontainers.image.revision` (tagged commit
    SHA) and `org.opencontainers.image.source` labels.
- **Fixed: release-audit gaps (story 34, `tsk-tranquil-kelp-tints`)** —
  the pre-tag audit (`AUDIT: FAIL`) found these, and they ship in 0.5.0:
  - **Favorites added on 0.4.x no longer flood their backlog.** 0.4.x
    stored an empty known-chapter list for a new favorite, so its first
    0.5.0 check reported every chapter as new (inbox rows, the digest
    count and, with auto-download on, one download per chapter). The
    store now marks every favorite whose list is empty once, in the same
    transaction that adds the marker column (`known_seed_pending`). That
    favorite's next successful check stores the live list as known (FMD2
    seeds every add, `uFavoritesManager.pas:1213-1232`) and reports 0 new.
    Later boots never mark again, so favorites created or seeded on 0.5
    keep reporting genuinely new chapters. An empty live list or a failed
    check keeps the marker, and a website transfer carries it. Regression
    test on a real 0.4.4 `app.db` (`server/test/fixtures/app-db-0.4.4/`,
    written by the v0.4.4 runtime).
  - **`FMD_AUTH` is whitelisted.** Caddy reads the snippet `import` as a
    glob, so a value such as `x*` matched nothing and silently dropped
    both the SSO and the public overlay's 403. `docker/Caddyfile` now
    refuses every other value. A glob or path Caddy can import (`x*`,
    `*`, `refuse`) gets 403 before any snippet runs. A name with no
    snippet file (typo, wrong case, stray space) still stops Caddy at
    startup (`File to import not found`), as before.
  - **Base image re-pinned.** `node:24-bookworm-slim` is now
    `sha256:57701ab7…` in the Dockerfile, the e2e mock, compose-check
    and `docs/docker-pinning.md`. The old pin had drifted, and
    `scripts/compose-check.sh` failed on any host with a docker CLI. A
    new offline test keeps the five copies in agreement. The release
    workflow comment and the docs no longer claim that the gates build
    the image: the gates container has no docker CLI.
  - **Release notes say exactly what is covered.** The proxy and
    allow-list cover site requests, not sync, FlareSolverr or webhooks.
    Cookie and `Authorization` stripping on cross-origin redirects
    applies to page-image and cover fetches, not to module requests
    (FMD2 parity, `httpsendthread.pas:642-674`). Both gaps are listed as
    known issues, along with the FlareSolverr port and the work folder a
    deleted running job leaves.
  - Smaller fixes: a refused save-to shows the server's reason (the
    first validation issue) instead of "invalid favorite update body".
    The OpenAPI text says a webhook secret is kept only while the URL is
    unchanged. README gains the `FMD_CATALOG_LIVE_*` rows, its layout
    tree and browser-profile text match `docker/compose.yml`, and the
    examples pin v0.5.0. `web/dist-web` is rebuilt from this tree.

- **Release prep: version 0.5.0, upgrade notes, TLA+ models in the repo
  (story 21, `tsk-profane-ironwood-hauls`)** — the root `package.json`
  (and the workspace mirrors) read 0.5.0, so `/healthz`, the boot log and
  the OpenAPI document report it. `docs/RELEASE-NOTES.md` gains 0.4.x and
  0.5.0 sections with the 0.4.x → 0.5.0 upgrade steps (the required
  reverse proxy first). The six TLA+ models behind the v0.5 fixes
  (`tla/JobLifecycle`, `EngineState`, `FavoritesPipe`, `LibraryLayout`,
  `SyncInstall`, `WsBackfill`) are now tracked with a `tla/README.md`
  index and a portable `tla/tlc` wrapper; raw TLC logs stay untracked.
  The eleven `server/test/tla-repro/` reproductions that asserted the
  pre-fix behaviour were not landed — each has a corrected regression
  test elsewhere in `server/test/` or `web/test/` (map in
  `tla/README.md`).

- **Fixed: favorites correctness sweep (story 26,
  `tsk-scenic-sleeper-wiggles`)** — auto-download jobs now carry the
  favorite's key (`payload.mangaKey`; the job service dropped it), so a
  finished chapter is merged into that favorite's own downloaded list
  again. Retry (the job action and the Attention retry-all) and Resume of
  a favorite's auto-download use the favorite's CURRENT save-to: fix a
  failed favorite's save-to, then Retry. Redownload still replaces the
  recorded file where it is, and jobs without a favorite key (manual
  downloads, rows queued before this release) keep their own save-to.
  Website transfer with "clear downloaded list" and the list import
  re-read the favorite after their live fetch: a rename, save-to,
  enable/disable or auto-download change made meanwhile is kept, and a
  chapter merged in meanwhile is not dropped. A favorite deleted or
  transferred away during either one stays that way: the transfer
  answers 404 and the re-import 409 ("removed during the import —
  skipped"), and nothing is written (before, a re-import recreated it,
  or left the series a favorite on two sites). The save-to inputs now say the value is
  relative to the library root (`library/`); the old
  `library/<site>/<manga>` placeholder named a layout the server does
  not use.

- **Pull-request CI (story 19, `tsk-copper-rudder-squeals`)** —
  `.github/workflows/ci.yml` runs the full gate battery on every PR
  into main and every push to main. It calls the same
  `.github/workflows/gates.yml` as the release workflow, so the two
  cannot drift. PR runs use `scripts/ci.sh --keep-going`, which
  reports every gate; the release gate stays fail-fast. The visual
  spec now holds `GET /api/library` pending on purpose. The 4 library
  fixtures caught that loading state by accident before story 05
  stopped retrying typed 404s. Known x64 CI flake documented
  (nodejs/node#67556; docs/runbook.md).

- **Security (BREAKING): a reverse proxy is now required
  (`tsk-sappy-leopard-prosper`, owner ruling 2026-12-27)** — fmd-web
  performs no user auth, yet the documented deployment published port
  3000 on every interface, so anyone on the LAN had full control and any
  website the operator visited could change it: a cross-site
  `text/plain` POST rotated the API token and a cross-site multipart
  FMD2 import set the global egress proxy (validated findings S1, S2,
  S3, NEW-1, NEW-4). The app now enforces the deployment its design
  assumes (`server/src/api/network-guard.ts`, every request and every
  `/ws` upgrade):
  connections are accepted only from loopback and `FMD_TRUSTED_PROXIES`
  (IPs, CIDRs or hostnames — 403 naming the setting otherwise;
  `/healthz` and `/readyz` stay open for probes); the Host the browser
  used must be `FMD_PUBLIC_ORIGIN`'s, or a loopback name for local
  clients (421 — DNS rebinding), with `X-Forwarded-*` honoured only from
  trusted proxies; state-changing requests and WebSocket upgrades with a
  foreign or `null` Origin, or a cross-site `Sec-Fetch-Site`, are
  refused (403 — whatever the content type); every response carries
  `frame-ancestors 'none'` + `X-Frame-Options: DENY`.
  `FMD_ALLOW_DIRECT=1` is a test-only escape hatch with a boot WARNING.
  **`FMD_PUBLIC_ORIGIN` is required whenever `FMD_TRUSTED_PROXIES` is
  set** — the app refuses to start otherwise (a rebound page reaching a
  shared trusted address could choose its own X-Forwarded-Host).
  `docker/compose.yml` now ships Caddy (digest-pinned) in front of the
  app, whose port is no longer published; the proxy itself is published
  on **127.0.0.1:8080 only** (http://localhost:8080). LAN/internet
  exposure is the explicit `docker/compose.public.yml` overlay, which
  refuses to start without `FMD_SITE_ADDRESS` (automatic TLS),
  `FMD_PUBLIC_ORIGIN` and `FMD_AUTH` (forward-auth snippets for Authelia,
  Authentik, oauth2-proxy/PocketID in `docker/caddy-auth/` — untested
  against a live IdP) and answers 403 with `FMD_AUTH=none`. The README
  quickstarts follow, and the new
  `docs/REVERSE-PROXY.md` covers Caddy, Traefik, nginx, Authelia,
  Authentik and PocketID, plus running behind an existing proxy.
  **Upgrading:** behind your own proxy, set `FMD_TRUSTED_PROXIES` to
  its address or container name and `FMD_PUBLIC_ORIGIN` to your URL;
  scripts keep working through the proxy (they send no Origin).
  **Behavior change for API scripts:** `GET /api/settings` and
  `/api/modules` no longer return the proxy password or the webhook
  secret — they report `proxy.passSet` / `webhook.secretSet`. On `PUT`,
  an omitted `pass` / `secret` keeps the stored value (`""` clears it;
  a proxy password is kept only while host and user are unchanged, a
  webhook secret only while the url is unchanged), so a webhook PUT
  without `secret` to the same url no longer silently unsigns deliveries
  (M4). New error codes: `forbidden`, `misdirected_request`.

- **Fixed: the weekly site-liveness check runs again
  (`tsk-usable-quadrant-slogs`)** —
  `.github/workflows/site-liveness.yml` failed every run since
  2026-11-23 without testing a single site: it started the harness
  straight after `npm ci`, before the workspace packages were built
  (`ERR_MODULE_NOT_FOUND`). The workflow now runs `npm run build` first,
  on Node 24 (the toolchain the release gates and the image use). One
  site can no longer abort the sweep: a site whose listing errors or
  throws is recorded as that week's skip and the next site runs (before,
  8Muses — no GetNameAndLink handler — ended the run with exit 1 and no
  state written). Modules without a directory listing are skipped up
  front with that reason (FMD2 only walks a directory when the handler
  exists, `uUpdateThread.pas:233`), the listing is sampled at page `0`
  like FMD2 (`uUpdateThread.pas:234`), and an API error envelope is
  reported as the attempt's failure reason instead of "series has no
  chapters". The one-off native crash seen during a bootstrap module
  sync did not reproduce in 14 live and 26 offline runs under glibc's
  checking allocator; no code change was made for it.

- **Fixed: a new favorite no longer treats its whole backlog as new
  (`tsk-pitchy-musket-endures`)** — adding a favorite stored an EMPTY
  known-chapter list, so its first check reported every chapter as new
  (One Piece: 1219 inbox rows, and with auto-download on, 1219 jobs
  against one host). FMD2 stores the chapter list it just fetched as
  already known on every add path (`uFavoritesManager.pas:1213-1232`,
  `frmMain.pas:2829-2836`, `uSilentThread.pas:434-441`), and fmd-web now
  does the same: `POST /api/favorites` fetches the series first and
  seeds its current chapter list (a failed fetch creates no favorite —
  502), the list import and the transfer "clear downloaded chapters"
  reload fetch before they write or delete anything, and the FMD2 file
  import keeps the file's list as FMD2 does. The new-chapter check also
  skips chapters already in the downloaded-chapters ledger, so
  favoriting a series you already downloaded, or removing and re-adding
  an auto-download favorite, re-downloads nothing. Only chapters that
  appear upstream after the add are new. The code comments that called
  the empty start "FMD2 parity" are corrected.

- **Fixed: favorites are checked on schedule even with "check at
  startup" off, and a new favorite is checked without a restart
  (`tsk-valiant-lobster-restricts`)** — with `checkAtStartup=false` the
  favorites scheduler never started, so no periodic check ever ran (an
  FMD2 settings import could switch it off silently). FMD2 keeps the
  startup check and the interval timer independent
  (`FMDOptions.pas:152-154`, `frmMain.pas:2078-2081`, `:6335-6336`); now
  the scheduler always runs when the interval is above 0 and
  `checkAtStartup` only decides whether the first sweep is immediate or
  one interval out. The scheduler starts only once the module registry
  is ready (after the first-run bootstrap, or a manual module sync when
  the bootstrap is disabled), so a fresh boot no longer produces a
  failure digest full of "registry not ready" errors. A favorite that is
  added, re-enabled or imported while nothing was scheduled is now
  picked up straight away (due one interval later, FMD2's next timer
  tick) instead of waiting for a restart.

- **Fixed: paste-URL Follow works for every site, and a blocked page is
  an error instead of an "N/A" series (`tsk-basic-spiral-tramps`)** —
  (a) FMD2 fills `MANGAINFO.URL` with `FillHost(RootURL, url)` before a
  module's GetInfo runs (`uData.pas:105`), and fmd-web did not. Only 32
  of 417 modules set the URL themselves, so `/api/info` returned `url:
  ""` (and `link: ""`) for MangaPill, MangaDex and most other sites.
  Paste-URL Follow then failed with "invalid favorite body", "Open by
  URL" and "Open manga page" broke, and the duplicate-follow check
  missed. The dispatcher now fills the URL the same way. (b) A
  Cloudflare 403 challenge body counts as a successful GET in FMD2 too
  (a non-empty body is success, `httpsendthread.pas:717`), so
  `/api/info` answered 200 with title "N/A" and 0 chapters, cached that
  for 60 s, and left the site's availability "unknown". A GetInfo that
  finds no title and no chapters, where the last request was an HTTP
  failure or an anti-bot page (FMD2's `checkantibot.lua` check), now
  returns a 502 `upstream_error` that names the cause. That error is not
  cached. An anti-bot page records the site as `unreachable` with an
  "anti-bot challenge" reason, and Attention files those failures under
  anti-bot, not dead site. A clean 200 that parses to nothing still
  gives FMD2's "N/A" result. Favorites no longer store the "N/A"
  placeholder as a title: the manga page sends the title it was opened
  with, and the server drops the placeholder.

- **Fixed: a site failure no longer reads "server unreachable", and
  Attention names sites and separates module/engine faults
  (`tsk-linear-bloom-sings`)** — (a) The client mapped every 502/504 to
  the proxy-outage copy ("the fmd-web server could not be reached… retry
  in a moment") before reading the body, and React Query retried it
  twice. The server sends 502 `upstream_error` with the real cause (TLS
  failure, anti-bot page, module error), so a site problem looked like a
  dead server. An app error envelope now wins at every status: its
  message renders as-is. Only a 502/504 without the envelope (a real
  proxy answer) is "server unreachable". Queries now retry only
  transport failures; a typed server answer surfaces at once instead of
  hitting the failing site again. (b) Attention headings and title-less
  Downloads rows showed the raw 32-hex module id: the triage name join
  was a Map built when the app started, before the module registry
  loaded, so `siteName` was always null. Names are now looked up live,
  and job rows (REST and WebSocket) carry an additive `siteName` field.
  A module that is no longer installed reads "Uninstalled site". (c)
  Attention gains the two NORTHSTAR §2 groups it was missing: **Site
  support broken** (Lua runtime errors, a missing handler, an unknown
  module, an empty page list on a live site) and **fmd-web faults**
  (pack / out-of-memory / stalled-worker kinds, engine-thread and
  disk-write errors). These are decided before the availability record,
  so a module bug or local fault is never filed as "Site down". The
  `TriageCause` enum gains `module_broken` and `engine_fault`.
  **Behavior change for API scripts:** cause `other` no longer contains
  pack, out-of-memory or stalled-worker failures (they are now
  `engine_fault`), so a `POST /api/triage/retry {"cause":"other"}`
  retries fewer rows than before; clients should tolerate cause values
  they do not know. A Lua runtime error on a site recorded unreachable
  stays "Site down" (a dead site's empty body causes it), and `connect
  EACCES` (an egress firewall) is a network failure, not an fmd-web
  fault. At 502/504 only error codes the server actually emits are
  trusted as its envelope; anything else is "server unreachable".
  Queries no longer auto-retry typed server errors, including a
  transient 500 `internal_error` or the 503 a stopping download lane
  answers; transport failures still retry twice.

- **Fixed: proxy, output defaults and per-module settings survive a
  restart and a module re-sync (`tsk-turbid-tray-kicks`)** — the global
  proxy and output defaults (also what an FMD2 settings import writes)
  were never saved to `app.db`, so a restart lost them. Per-module
  enable/disable, option values, cookies and proxy override lived only
  in memory and were wiped by every module sync (`POST
  /api/sync/modules`, the bootstrap) even without a restart; valid
  option values were checked and then thrown away. All of them are now
  stored in `app.db` (keys `proxy.global`, `output.defaults`,
  `modules.settings`), loaded at boot and kept across re-syncs; settings
  for a module a new tree drops are kept for when it comes back. Module
  rows gain an optional `optionValues` field (additive wire change) and
  the Configure dialog starts from the saved values. The proxy password
  and module cookies are stored in plaintext, like the webhook secret.
  Known gap: modules do not yet receive the saved option values at run
  time (the engine still hands Lua the defaults).

- **Fixed: outbound traffic fails closed — the proxy and
  `FMD_HTTP_ALLOW_HOSTS` hold on every site hop
  (`tsk-swarthy-snorkel-wounds`)** — operator review F4 + NEW-3. The
  configured proxy was dropped when module HTTP objects were built, so
  info, favorites checks, chapter hooks and the live-scrape walker all
  went direct (only the Check button used it); account logins never had
  it; page images and covers used a plain fetch with no proxy, and page
  images ignored the allow-list too (a chapter downloaded from an
  off-list CDN). One outbound policy (`engine/shims/outbound-policy.ts`)
  now applies allow-list + SSRF guard + the module's effective proxy:
  pinned on the engine transport (main thread and the engine worker's
  `transportFor`), and as an async fetch for page images and covers that
  re-checks every redirect hop. A dead proxy fails the request; it never
  falls back to direct.

- **Fixed: a quickstart install can reach live sites, and a stalled
  first-run bootstrap recovers on its own
  (`tsk-weathered-plaza-supports`)** — operator review F1 + F13. The
  image, `docker/compose.yml` and every README quickstart left
  `FMD_HTTP_ALLOW_HOSTS` unset, so every site call failed (502 `loopback
  transport refuses non-loopback host`) and the error never named the
  variable. The image and compose now default it to `*` (any public
  host; private/link-local IP literals stay refused, covers stay bound
  to their module), the quickstarts set it explicitly, the refusal names
  `FMD_HTTP_ALLOW_HOSTS` and the fix, and the boot log states the egress
  posture. The first-run bootstrap used to give up after 3 attempts and
  stay unready forever behind a green `/healthz`; it now retries with
  capped exponential backoff (1.5 s → 60 s) until it succeeds or
  SIGTERM, and `/readyz` shows the last failure and the retry countdown.
  The outbound-policy gate in front of the transport (entry above) uses
  the same refusal text, and a policy refusal (off-list host, non-http
  scheme, private IP literal) is platform policy: it never marks the
  site `unreachable` (found while integrating the two fixes).

- **Fixed: the reported version is the released version, and license
  metadata matches `LICENSE` (`tsk-amber-marsh-waits`)** — `/healthz`,
  Settings → About and the OpenAPI `info.version` said `0.1.0` through
  four releases (a hard-coded `SERVER_VERSION`). The root `package.json`
  `version` is now the single source of truth: the server reads it at
  runtime (`server/src/version.ts`), every workspace `package.json`
  mirrors it (bumped to 0.4.4), and the image version label is the
  `FMD_WEB_VERSION` build arg the release workflow derives from the tag
  — the Dockerfile fails the build when tag and `package.json` disagree.
  License: every `package.json` `license` field and the image's
  `org.opencontainers.image.licenses` label said `MIT` while `LICENSE`
  is GPLv2 (fmd-web re-hosts FMD2's GPLv2 Lua modules, 53622ba); all now
  say `GPL-2.0-only`.

- **Fixed: one library folder per series, no shared staging, no residue,
  no guessed relinks (`tsk-dual-column-verifies`)** — TLA+ LibraryLayout
  / LayoutMigration findings. The series folder is now the WHOLE
  sanitized title like FMD2 (`frmMain.pas:2812-2821`,
  `uBaseUnit.pas:1804-1813`): it used to keep only the last `/`-segment
  and drop everything after `?` or `#`, so "Fate/stay night" and "Ranma
  1/2" landed in the wrong folder and DanMachi and Sword Oratoria shared
  one. Each series' folder is computed once and persisted
  (`library_series_folder`); a suffix (`[<module>]`, then `(2)`, `(3)`
  …) appears only on a real collision, and existing series keep the
  folder they already use — nothing is moved. Download work dirs moved
  to `<data>/staging/work/<hash>` (two series can no longer share cached
  images) and are removed once the chapter is recorded; the finalizer
  stages outside the library, so no `.tmp-` folders appear in it, and
  the boot sweep removes leftovers from older versions. A download never
  overwrites a file the ledger does not record for that series (the job
  fails naming the path), the file-state relink only looks inside the
  row's own series folder, and the layout migration is journaled
  (crash-safe) and only prunes the folders it emptied.

- **Fixed: deleting a job never crashes the server, cancel always wins,
  and a chapter has at most one live job (`tsk-fabled-myriad-hauls`)** —
  TLA+ JobLifecycle F1–F7. Deleting an in-flight job could crash the
  server; a vanished row is now a lost race, with a process-level safety
  net. A cancel, pause or delete is honored in every window of a
  download — pacer wait, hook setup, after the page fetch, packing — and
  the chapter is then abandoned with no library file and no ledger
  entry. There is at most one live job per chapter: a second request
  replays the live one. A FINISHED chapter (a done job or a library file
  on record) is not downloaded again unless asked (`redownload: true` or
  the redownload action; otherwise a 409 `already_downloaded`, and
  download-all lists it under `skipped`); the downloaded-chapters ledger
  alone does not block, because FMD2 writes it at enqueue
  (`frmMain.pas:2782`, `uSilentThread.pas:393`). A SIGTERM drain
  mid-download leaves the job resumable (`retry`, attempt refunded,
  markers kept) instead of "failed: hub is closed". A file finalized but
  not recorded (database full or busy) is rolled back and retried rather
  than left untracked. "Retry all" in Attention counts one entry per
  chapter and never creates duplicate jobs.

- **Fixed: browsing, login and cookies on the engine thread
  (`tsk-wrinkled-sequoia-endures`, tla/EngineState F1–F5, F9)** — (a)
  The live-scrape directory walk (a browse of any site without an
  installed catalog — 412 of 418 modules) and account login ran their
  module HTTP on the server's main thread, so a slow site froze the API,
  live updates, downloads and health checks for the whole walk
  (measured: 3 s for 4 pages). Both now run on the engine worker with
  info and downloads; the main loop stays free. (b) Cookie updates were
  lost: an operation sent the cookies the server had when it was queued,
  and wrote its whole cookie copy back afterwards. A rotated session
  could be reverted to the dead value, and cookies a module deleted (a
  logout) came back. An operation now reads the module's cookies when it
  starts (a download re-reads them before every page step) and writes
  back only what it changed, deletions included, in completion order.
  Cookies the SITE deletes (`Max-Age=0`, an `Expires` in the past, an
  empty value, PHP's `name=deleted`) are now removed instead of being
  kept and sent back (FMD2 drops them,
  `httpcookiemanager.pas:146-155,273-274`, `synapse/httpsend.pas:793`).
  (c) Account login reported success but its session cookies never
  reached later requests. They now land in the module's cookies, are
  sealed into the account row, and are restored at startup (FMD2
  restores module cookies at startup, `WebsiteModules.pas:614-621`). A
  worker that exits with code 0 now fails its pending requests instead
  of leaving them hanging. A long browse no longer holds up anything
  else — see the next entry.

- **Fixed: live updates converge — a stale refetch never reverts a newer
  update, a restart forces a resync, replays never toast
  (`tsk-usable-moonlight-reviews`)** — TLA+ WsBackfill findings. A list
  fetch served before a job changed but delivered after its WebSocket
  update put the old row back (a cancelled job showed as queued again,
  in the list and the nav badge, until a reload); both write paths now
  keep the newer row, and `updatedAt` is a strict per-row version (every
  queue write bumps it, including the shutdown requeue). After a server
  restart the WebSocket cursor was replayed against the new instance's
  event ids; every hub now has an epoch, and a cursor from another
  epoch, or no cursor at all, gets a full resync. Replayed events no
  longer fire completion toasts or the nav dot on every reload. Deletes
  and retention prunes force one resync (no ghost rows after a reload),
  a failed resync refetch retries with backoff, and running rows in REST
  reads carry the same live progress as the WebSocket. Wire changes are
  additive (`epoch`, `replay` on WebSocket frames).

- **Fixed: catalog/module install integrity — validate before replace,
  self-repair broken catalogs, honor pin bumps
  (`tsk-ebony-steeple-loses`)**. A zero-byte or garbage catalog from
  upstream no longer replaces the installed good copy: every extracted
  db is probed (SQLite header, read-only open, `quick_check`, the
  `masterlist` columns) before the atomic rename, and a refusal is a
  typed `invalid-catalog:` failure. A deleted or corrupted installed
  catalog repairs itself on the next sync (its stored ETag is dropped
  instead of answering 304 forever), and the bootstrap no longer trusts
  a receipt without a valid db. Bumping `FMD2_LUA_SHA` on an existing
  data dir now runs module sync at boot (a refused sync keeps the
  installed tree, loudly); a `lua/` lost mid-swap is restored from its
  backup at boot, and crash leftovers are swept. Concurrent syncs of one
  catalog / of modules join the one in flight; the registry sweep and
  tree swap are serialized; "Sync all catalogs" covers user-installed
  catalogs; SIGTERM during the catalog stage no longer reports ready.

- **Fixed: favorites checks are race-free, a restart never burns the
  download queue, and a favorite's save-to applies to its auto-downloads
  (`tsk-skilled-geyser-feels`).** One check per favorite at a time
  (scheduler, check-now and batch join it); a check never resurrects a
  deleted favorite or reverts a mid-check edit. The download lane holds
  its claims until the module registry is booted (it logs "waiting for
  the module registry" while held); rows an earlier version failed with
  "unknown module" on a restart are re-enqueued once on upgrade.
  **Changed: save-to is always RELATIVE to the library root.** Every
  write path (favorite edit, download and batch-download create) rejects
  an absolute or escaping (`..`) save-to with a 400, and the finalizer
  realpath-clamps the folder (symlinks included). A job whose stored
  save-to escapes the library fails with a clear reason (shown in
  triage); the stored value is not rewritten — edit the favorite's
  save-to, then re-run the chapter. **Note (one-time, on upgrade):**
  each favorite now remembers which chapters it already announced to the
  Home inbox, so an acknowledged chapter no longer comes back after the
  30-day inbox purge. Favorites carried over from an earlier version
  start with an empty memory: a not-downloaded chapter whose inbox row
  was already purged may appear in the inbox once more on the first
  check after the upgrade, then never again.

- **Fixed: the test battery tells the truth
  (`tsk-daring-hurdle-kicks`)** — one product bug: the cover cache prune
  could delete the cover it had just stored when two files shared a
  millisecond mtime. The rest is test infrastructure: every DOM test
  file unmounts its trees (the install-progress "Unhandled Error" after
  teardown is gone), the checkpoint-stall and drain drills are
  deterministic under load, the Playwright smoke projects run with
  `retries: 0`, the virtualization perf specs assert settled DOM facts
  instead of frame timing (so the release gate's "Settings site list"
  exemption is retired), and the vitest leg of `scripts/ci.sh` writes a
  Node diagnostic report on a V8 fatal error.

- **Fixed: a long live-scrape browse never stalls info, logins or
  downloads; leaving the page stops it (`tsk-ebony-henna-strolls`)** —
  the live-scrape directory walk now runs on its own engine thread, so a
  site info request, a login or a download's next page step no longer
  waits behind a walk page (up to the 15 s request budget, or a 65 s
  anti-bot solve). Measured: during a 24-page walk at 500 ms/page, info
  for another site took 37–64 ms (alone: 40–156 ms) and a chapter-image
  step 16–23 ms (alone: 15–27 ms); on one shared thread they took
  750–1060 ms and 520–540 ms. Both threads share one cookie jar on the
  main thread; changes from either apply in completion order. At most
  `FMD_CATALOG_LIVE_CONCURRENCY` walks run at once (default 2, now
  capped at 4), one per site. A walk stops when every browser waiting on
  it disconnects: the page request in flight finishes, then no further
  request is sent and nothing is cached. The walk thread starts on the
  first browse and shuts down after 60 s idle. Memory: about +115 MB RSS
  while both threads are warm, about +80 MB after the walk thread shuts
  down.

## [0.4.4] — 2026-12-05

- **Fixed: the download queue renders by a deterministic state-priority
  ladder (`tsk-obscure-manger-paints`)** — the v0.4.3 owner-reported
  live pain: the queue "doesn't surface the active downloads to the top
  — it doesn't seem to be ordered". The list assembled in raw
  creation/id order, so a long-running download (the oldest row) buried
  under newer queued/failed/done rows as the queue grew. The ladder is
  defined ONCE in `@fmd/contract` (`compareJobsByDisplayLadder`) and
  consumed by every place a job list assembles: running > failed >
  paused (held queued rows) > queued/retry > terminal (done/cancelled)
  — newest transition (`updatedAt`) first within a tier, job id as the
  final tiebreak (a total order, deterministic under any input
  permutation). The server's two `list()` implementations (the
  in-memory dev/test double + the SQLite download lane) page by it, so
  a running download always lands on page 1 however deep its creation
  id sits; the keyset cursor becomes a composite boundary over the
  ladder key (stable under concurrent inserts — the pagination-
  stability test passes untouched). The Downloads page re-sorts the
  assembled rows by the SAME function and dedupes by id, so WS state
  flips re-sort the rendered list LIVE between refetches: a job
  finishing drops down and a queued job starting lifts to the top the
  moment the cache patch lands, with no refetch (pinned by a
  state-flip unit test). No row redesign, no wire-schema change (only
  the cursor's opaque contents and the OpenAPI route description
  changed — snapshot regenerated); the WS event→wire projection now
  carries `paused` so a held row keeps its tier across live patches.
  Mobile-first rows untouched (order only). Optional filter-chip row:
  already shipped by the downloads-parity lane (state chips,
  URL-as-truth) — not duplicated.

## [0.4.3] — 2026-12-05

- **Added: the all-sites union search is now RANKED, DEDUPED and
  visually disambiguated (`tsk-arctic-oregano-sweeps`)** — the
  owner-reported live pain cluster (searching 'tower dungeon' served
  results that "don't show anything meaningful"): three defects, one
  lane. **(1) Relevance ranking (server-side, catalog-only, zero
  network)**: page order is the deterministic ladder — exact title
  match (case/punctuation-normalized) > prefix > word-boundary >
  substring > filter-only (summary/genres/alttitles FTS matches) —
  with chapter-count DESC then site-name tiebreaks, so the
  alphabetical accident ('Admission is a Waste of Time', matched only
  through its summary) no longer sits above the series the user
  actually meant; zero-chapter and 'Updating' rows are de-prioritized
  (sunk below every healthy row of their tier, never hidden). Every
  result row carries the server-computed `relevance` contract
  (tier + de-prioritized flag — wire change, OpenAPI snapshot
  regenerated) and the exact tier renders an 'exact match' badge.
  **(2) Deduplication at the union boundary, keyed (siteId, canonical
  title)** — the duplication root cause is named and fixed: the v1
  walk advanced each site lane's consumed-row COUNT in comparator
  order while slicing store pages in STREAM order, so a page could
  RE-SERVE rows an earlier page already emitted (whole blocks
  re-listed, the same (site,title) twice), and FMD2-DB masterlists
  independently carry duplicate rows under different links
  ('Boukensha Party…' twice on one site). The v2 walk scans each
  lane's stream monotonically (scan starts that only move forward)
  with an emitted-family digest ledger in the cursor, and collapses
  catalog-internal families in-pool — a row is never re-emitted, and
  the accumulated render additionally collapses any far-apart family
  sibling client-side, so the visible list shows one row per series
  per site. v1 cursors are rejected with a typed 400 (the ordering
  contract changed — a stale walk position is a lie). **(3) Visual
  disambiguation**: union rows render cover thumbnails through the
  existing same-origin `/api/cover` proxy (the wire carries an
  optional `cover` url; FMD2-parity catalogs carry no cover column in
  the masterlist schema — those rows degrade to the shared No-cover
  placeholder, never an empty box) and de-prioritized rows render
  muted with `data-deprioritized`. Pinned by unit tests (the ladder's
  every tier and tiebreak; the (site,title) dedup over seeded
  multi-catalog fixtures with planted duplicates; the complete,
  duplicate-free two-page walk with a store order that deliberately
  disagrees with the ladder) and e2e ('searching tower dungeon':
  exact-match series on top, covers decoded through the proxy,
  de-prioritized rows muted, zero duplicate pairs across Load more).

## [0.4.2] — 2026-12-05

- **Added: every empty state names its next workflow action — the
  three remaining dead ends carry remedy actions (R7/F-6,
  `tsk-remote-papaya-folds`)**: the UX-workflows redesign's R7
  residual, filed from the lane's closeout: the Browse per-site 'No
  entries' state (the catalog answered zero) ended in prose, the
  'No list available for this site' panel (a site without ready-made
  lists and without directory capability) had no exit, and the
  inbox's caught-up celebration named no next workflow. Each now
  carries exactly ONE named action, the same remedy-link idiom the
  exclusion row uses (an action, never prose alone; no layout
  changes beyond the empty-state bodies): zero-entries adapts to
  what was narrowing — a typed query gets 'Search all sites'
  (widen scope: the all-sites union search CARRYING the query, FMD2
  cbSearchFromAllSites parity), filters-without-query get 'Clear
  filters', a bare zero gets 'Choose another site' (the picker); the
  no-list panel carries 'Choose another site' → `#/browse?sites=1`;
  the caught-up card carries 'Browse for something new' → `#/browse`
  (W4's documented exit). The family is now gated, not reviewed:
  `web/test/empty-state-action-gate.test.ts` (the
  exclusion-remedy-gate's AST method, structural per empty-state
  unit) fails on any watched `<EmptyState>` or hand-rolled card
  (zero-results / no-list / caught-up vocabulary — the
  search-family states landed earlier are pinned too) whose own
  body lacks an action (the `action` prop, a Button, an anchor, or
  the shared install hand-off); a NEW actionless empty state in
  these families fails a test. Pinned per state by unit
  (`web/test/browse-empty-state.test.tsx` — all three adaptive
  branches with their navigations;
  `browse-provision.test.tsx`'s no-list panel click-through;
  `inbox-page.test.tsx`'s caught-up link href) and by e2e
  (`web/e2e/onboarding.spec.ts` asserts the caught-up card's
  'Browse for something new' link on BOTH playwright projects).
  Gates green via node_modules/.bin: tsc, eslint, the full web
  vitest suite (58 files / 425 tests) and the affected e2e specs
  (onboarding, arrival-experience, a11y, browse-list-polish, smoke —
  29 passed across the desktop + mobile projects); the visual
  fixtures are untouched (no shot page renders a changed empty
  state — the browse fixture shoots the entries view; inbox is not
  shot; browse dark/light shots re-run clean against the committed
  fixtures). UX-WORKFLOWS.md §A/§D R7/§E F-6 updated to landed.
- **Changed: ONE install action = ONE progress experience — the
  site-browse auto-provision rides the shared install-progress
  surface; the bespoke provision toast is gone (R6/F-2,
  `tsk-obscure-drifter-orders`)**: the last R6 divergence after the
  onboarding merge: opening a catalog-less site in Browse fired the
  automatic `POST /api/sync/catalog/:id` behind its OWN progress
  shape — the bespoke `ProvisionToast` component with the
  'Preparing <site>…' opener, its own machine→toast projection and
  its own settle copy, a second install-progress experience running
  beside the row-level action's. The component is DELETED: the
  auto-provision now opens the SAME toast ('Installing the <site>
  site catalog…'), advances through the SAME WS phase vocabulary
  ('<site>: Downloading the site's list…' with the determinate bar —
  the page's own machine subscription mirrored through the shared
  `<InstallProgressWatch>`, no second socket), and settles from the
  SAME REST resolution ('<site> catalog installed' | 'ready' |
  'FAILED' | the no-catalog taxonomy) — everything from the ONE
  shared module `web/src/components/catalog/install-progress.tsx`
  that the row-level action (`InstallCatalogCore`), the Settings
  registry's re-sync sibling and the onboarding installer already
  ride; cancel/unmount withdraws the toast without a verdict (the
  request stays idempotent — the one behavioral difference, kept).
  Pinned twice: the GREP GATE (`web/test/install-progress-gate.test.ts`
  — an AST walk of web/src's user-visible strings; any file outside
  the shared module carrying install-progress copy fails, and the
  wiring leg pins that every install surface imports the module) and
  the CROSS-SURFACE e2e parity spec
  (`web/e2e/install-progress-parity.spec.ts` — the settings hand-off
  and the onboarding installer assert the IDENTICAL
  opener/phase/terminal strings through one shared helper, under
  both the desktop and mobile projects). Full gates green via
  node_modules/.bin: tsc, eslint, vitest (277 files, 2640 tests
  passed), the desktop e2e sweep (88 passed; one documented
  load-flake passing on retry), the affected mobile specs, and all
  32 visual baselines stable.
- **Added: the first-run welcome flow + the webhook settings UI land
  on main — the archived onboarding lane merged (F-1,
  `tsk-weathered-marsh-generates`)**: the v0.4.0 release-notes bullet
  described a first-run onboarding flow the tag never carried (the
  lane `1bcc24b` lived only on `archive/sibling-2da16f4`). The lane
  is merged onto main as a CONTENT-CARRY (a literal merge commit is
  impossible in this shared dirty worktree, and the branch's other
  two commits already landed as cherry-picks — the carry resolves in
  favor of the UX-workflows closeout's shared surfaces; the branch
  ref remains the provenance record). What lands: the welcome card
  on the empty inbox ("Choose your sites" — a hint, never a gate),
  the three-step flow as URL truth (`?welcome=1`,
  `?step=sites|files|notify` — shareable, reloadable,
  back-navigable; invalid steps fall back to sites), the one-way
  server-side completion flag (`PUT /api/settings/onboarding`, the
  only new state; skip and finish both land there), the files peek
  (display-only: the deployment-level library root, the cbz default,
  the frozen example filename), and the FMD2 import escape hatch.
  ALIGNMENT (I3/R4/R6/I7): the flow's site rows are the SHARED
  SiteRow (same chips as every site list) with the row-level 'Install
  catalog' action wherever the catalog is missing — the flow's
  original bespoke checkbox-and-batch installer is GONE; the
  preferred-sites star is the allowlist seam; installs ride the ONE
  install-progress experience (the new shared
  `web/src/components/catalog/install-progress.tsx`: same opener
  copy, WS phase vocabulary, REST settle on every surface — the R6
  seam). The webhook settings form (url + optional secret +
  test-send, current event toggles carried so a save never resets
  operator mutes) gains its PERMANENT Settings home:
  `#/settings?section=webhook` (a visible section chip), with the
  flow's step 3 embedding the SAME component. Pinned by
  `web/test/onboarding-flow.test.tsx` (31 tests: flag gating, card
  actions, URL truth, shared-row rendering + dimming, row-level
  install, star seam, no-catalog honesty, files peek, webhook save,
  finish/skip, Settings re-entry + the webhook home),
  `server/test/api/settings-onboarding.test.ts` (5), the new
  `web/test/install-progress.test.tsx` (17 — the seam's copy table,
  WS phase advance, terminal taxonomy), and the e2e
  `web/e2e/onboarding.spec.ts` (desktop + mobile: the full happy
  path through the row-level install, the star, finish → flag →
  card-gone → Settings re-entry → the webhook home; plus the
  card-skip leg). Settings visual fixtures regenerated for the new
  section. No release tag (tagging is the release story's act
  alone).
- **Changed: one concept one word — user-facing copy says 'site'
  (I1/F-5, `tsk-pallid-lumber-plumbs`)**: the UX workflows contract
  (docs/UX-WORKFLOWS.md §C I1) fixes the ONE user-facing word for a
  manga source: *site* — never 'website'/'module'/'source' (those
  stay the internal wire/engine vocabulary: module ids, the FMD2
  Lua-module ecosystem, `?section=websites`). The sweep: the Settings
  section nav chip and registry heading read 'Sites' (the URL id
  `?section=websites` and `SITE_MANAGEMENT_SECTION` are byte-stable —
  URL ids are API, not copy), the module-search placeholder and
  no-match line say 'sites', AttentionPage's dead-site registry link
  reads 'Availability in the Sites registry', and the residual leaks
  are swept — favorites 'Website' column + tooltips, the transfer
  dialog, capability-badge tooltips, proxy copy, mirror counts,
  paste-URL guidance, sync toasts, loading/empty states and
  assorted aria-labels all say *site*. **Enforced by test:** the new
  `web/test/site-vocabulary-gate.test.ts` walks the `web/src` AST for
  user-visible text only (comments, code identifiers, testids, URL
  ids and API paths are invisible to it by construction) and fails on
  any 'website'/'module'/'source' word, with a reviewed allowlist for
  the genuinely technical strings (the section URL id, the %WEBSITE%
  filename token, the FMD2 export field names, `modules.json`,
  'source of truth'). Affected spec text assertions updated; the
  settings + favorites visual fixtures regenerated via the
  reviewed-update flow.
- **Added: the sites registry's mirror-group signal — same-name
  mirror rows carry the pickers' ×N annotation (I3/F-4,
  `tsk-verdant-henna-pearls`)**: the Settings sites registry (the
  canonical site-management surface) renders one row per module id —
  correct, since enable/configure/resync/install are per-mirror
  actions — but ~350 of the live registry's 454 rows are catalog-less
  mirror modules sharing a name, and fifteen MangaPark rows read as
  fifteen unrelated rows. Every same-name row now carries the SAME ×N
  annotation the Browse site picker and the scope selector use
  (SiteRow's `mirrors` prop, fed by the new
  `mirrorCountsByName`), counted over the FULL registry so a facet
  (catalog=missing, language, setup, availability) narrows the rows
  without ever rewriting a site's mirror count. Presentational only:
  no rows are collapsed, every per-module control still addresses
  its own module id, and the URL vocabulary is untouched (pinned by
  `web/test/settings-registry-mirror-groups.test.tsx` and the
  settings e2e contrast pin — the picker still name-dedupes to one
  row; the registry keeps all three with the group signal).
  Settings visual fixtures regenerated via the reviewed-update flow.
- **Changed: primary nav consolidated to six destinations — Library
  folds under Downloads as a segmented view (I4,
  `tsk-surging-deckhand-recants`)**: the shell shipped seven primary
  destinations against the workflows contract's ≤6 invariant
  (docs/UX-WORKFLOWS.md §C I4). Owner decision (consolidation A):
  the pipe's two oversight surfaces are ONE destination — what is
  moving (Queue, `#/downloads`) and what landed (Library, `#/library`)
  — with a shared segmented control on both pages (the Inbox
  ViewTabs pattern: plain links, URL-as-truth, touch-token targets);
  `#/library` deep links are unchanged and W5/W6 stay one hop deep.
  Attention keeps its destination (the badge-driven hop is earned).
  The set — Inbox · Browse · Favorites · Downloads · Attention ·
  Settings — now agrees across the bottom tab bar, the desktop tab
  row and the command palette's Navigate group (the palette gains
  Inbox + Attention, drops the standalone Library row), is pinned by
  `web/test/primary-nav.test.tsx` (count + set + cross-surface
  agreement) and by exact-count assertions in the a11y tab-cycle and
  touch-audit mobile-shell specs; all 32 visual baselines regenerated
  via the reviewed-update flow.
- **Added: the UX workflow redesign — the 'how do I enable a site'
  dead end closed, one canonical site-management surface, and the
  search→install hand-off with return-to-origin** (owner-reported
  v0.4.1 pain: "It is not clear how to enable a site — when I
  search, everything shows no catalog installed"): the search-excluded
  chips/summary now carry their remedy as an action — an "Install
  site catalogs" hand-off linking directly to the sites registry
  filtered to installable sites (`?catalog=missing`, a new facet),
  with the origin hash riding as `from` so a completed install
  RETURNS the user to their search with the site now participating
  (a manual Return link is always present; a failed install stays
  and says so). The scope selector and the site picker expose a
  "Manage sites" affordance to the same surface; every site list
  (registry, picker, scope multi-select) renders the SAME shared
  SiteRow with the same chips, name-deduped where a picker
  (mirror ids collapse, ×N) and per-mirror where management; and
  every row reporting a missing catalog carries the row-level
  "Install catalog" action (the existing per-site catalog
  provision behind one shared progress toast). No dead-end
  exclusion messaging anywhere — enforced by an AST gate test.
  docs/UX-WORKFLOWS.md lands with this: the page inventory and
  verdicts, the eight canonical workflows, the seven invariants,
  the R1–R7 requirements map, and the P1/P2 follow-up findings
  (each filed as a story with its ID recorded in the doc).
- **Fix: all-sites union search OOM-crashed the server on the first
  search after bootstrap** ([v0.4.1 incident], first real k8s
  deployment): the main process hit `FATAL ERROR: Reached heap limit
  Allocation failed - JavaScript heap out of memory` (Mark-Compact at
  ~1 GiB — V8's ceiling under the 2 Gi cgroup) with just 4 installed
  catalogs. Root cause: FTS sidecars are built LAZILY by the first
  search (install never builds them), and the sidecar build
  materialized each catalog's ENTIRE masterlist as a JS array
  (`.all()` → ~1 GB of live row strings across 4 real FMD2-DB
  catalogs), with whole-file `readFileSync` sha256 hashing on the
  catalog-open path compounding the RSS pressure. The build now
  streams row-by-row (`.iterate()` — one row alive at a time, peak
  heap O(1) rows) and the hash streams in 1 MiB chunks; the union
  search's peak heap is bounded, independent of catalog count/size. A
  regression test runs the REAL union-search path (lazy sidecar builds
  included) over a seeded 4-catalog fixture in a child node process
  under `--max-old-space-size=256` and asserts a full result page —
  the pre-fix code deterministically V8-fatal-crashes it. (The
  cluster-side 2 Gi→4Gi limit raise already deployed is interim relief,
  not the fix.)
- **Fix: client crashed with `undefined is not an object (evaluating
  e.error.message)` when the server died mid-request** (owner-reported,
  Safari): the shared fetch error path assumed every failure carries
  the typed §10 envelope — when the OOM'd server dropped the request,
  openapi-fetch handed the error path a raw/empty/non-JSON body (or a
  proxy's 502/504 HTML), and the handler threw a TypeError instead of
  rendering feedback. Every malformed shape (network rejections, empty
  bodies, non-JSON bodies, non-envelope JSON, gateway 502/504
  regardless of body) now resolves to a typed ApiError with a human
  "server unreachable"-class message rendered by the existing
  toast/banner surfaces; each shape is unit-tested through the real
  generated client.
- **Fix: published image 404'd the SPA unless `FMD_STATIC_DIR` was set
  explicitly**: the static handler never mounted when the env was unset
  (assembly.ts read it with no default) even though the image ships the
  bundle at `/app/web/dist-web`. Unset env now defaults to that path
  WHEN it exists (explicit env still overrides; dev checkouts without
  the env stay API-only), so the documented published-image flows
  (docker run, compose) serve the SPA with zero env. A
  container-equivalent regression test pins the resolution precedence
  and the SPA-root serve.

## [0.4.1] — 2026-12-03

- **Fix: the published image crashed at boot on Node 22 — base bumped to
  the CI-certified Node 24 LTS line** ([hotfix]): the v0.4.0 image ran
  `node:22.14.0-bookworm-slim` while the bundled undici requires
  `node:zstd` (Node 22.15+; the release gates certify on
  `node:24-bookworm`) — the container crashed at module load
  (`TypeError: Cannot read properties of undefined (reading 'bind')` in
  undici's decompress interceptor) before ever binding its port. Both
  Dockerfile FROM stages now pin `node:24-bookworm-slim` by fresh
  registry digest (the e2e mock pin, compose-check's FRESH gate, and the
  docker-pinning table move with it). No application changes.

## [0.4.0] — 2026-12-03

- **First-run onboarding: choose your sites on day one**
  ([salted-pintail-shines]): the empty inbox now carries a first-run card
  — pick site catalogs through the existing per-site machinery (curated
  starter set, availability-dimmed, seeds the preferred-sites allowlist,
  FMD2-import escape hatch), a display-only files peek (library root with
  its deployment-level honesty, output format, an example
  '0004 Ch.002.2.cbz' filename), and an optional embedded webhook step;
  one server-side completion flag, skippable, re-openable from Settings;
  no token step (auto-generated) and no cadence step (sane defaults).

- **All-sites search: the excluded-sites wall collapsed**
  ([sought-keystone-seizes]): the Browse union view rendered one 'no
  catalog installed' badge per catalog-less module — ~350 of 454, mirror
  ids duplicating names — an unusable wall between the search box and
  the results. Past ten unique names it now renders ONE summary chip
  (tooltip keeps the explanation, text names the live-scrape remedy)
  with the full name-deduped list behind a keyboard-accessible
  disclosure; small lists keep today's per-site chips.

- **The release pipeline: a tag push now publishes, not just marks**
  ([marble-sushi-squeals]): today a tagged release produces only a git
  tag — .github/workflows/ held just site-liveness.yml, and the
  Dockerfile header described CI discipline (digest-pinned base,
  double-build SBOM) that did not exist. The real pipeline:
  `.github/workflows/release.yml` triggers on `v*` tag push (+
  workflow_dispatch re-runs of an existing tag) and runs three jobs:
  (1) GATES — the full battery via `scripts/ci.sh`, the single gate
  definition (contract, lint, tsc, engine-boundary + mutation, full
  vitest, design/no-chapter-number/no-channel-adapters gates, smoke +
  visual e2e with the documented Settings-perf-pair exemption, corpus,
  e2e phases 2 + 3) — red gates publish nothing; (2) IMAGE —
  `docker/Dockerfile` built at the tagged commit (base NOW pinned by
  index digest directly in the FROM lines — the same
  `sha256:1c18d9ab…` the e2e mock pins and compose-check.sh
  re-resolves at gate time, so base drift fails the battery), pushed
  to `ghcr.io/lenaxia/fmd-web` as the exact tag + `vX.Y` alias +
  `latest` ONLY when the tag is the newest stable version
  (scripts/release/image-tags.ts: semver compare; prereleases never
  get aliases or latest), SBOM generated (sbom-action/syft, SPDX-JSON)
  as a workflow artifact; (3) RELEASE — the GitHub Release created
  from the tag with that version's CHANGELOG section as the body
  (scripts/release/notes.ts; stable tags without a section FAIL —
  prerelease tags get an honest fallback body) and `sbom.json` as the
  asset; prerelease tags marked as GitHub prereleases. Permissions are
  job-scoped minimal: contents:read (gates), contents:read +
  packages:write (image), contents:write (release — creating a
  release IS a contents write; granted to that job only). ci.sh grew
  the documented exemption knob (FMD_E2E_GREP_INVERT — default off,
  every test still runs locally; the release workflow passes the
  'Settings site list' phrase, verified via playwright --list to hit
  EXACTLY the two charter-exempt specs). Install docs: README now
  leads with the published ghcr image (docker run + compose install
  snippet + repo-compose env overrides — docker/compose.yml's
  `image:` became `${FMD_WEB_IMAGE:-fmd-web}:…`, default unchanged so
  the e2e leg's `fmd-web:local` assertion is untouched), plus a
  release-process section; docs/runbook.md gained the ops-side Release
  section; docs/docker-pinning.md was corrected to the implemented
  reality (digest pinned IN the Dockerfile; per-release SBOM; the
  never-implemented double-build SBOM diff retired). Release tooling
  is tested in-tree (scripts/test/release.test.ts — section
  extraction incl. em-dash headers and regex-escaping, fallback-body
  policy, semver latest/alias rules, CLI spawn checks; wired into the
  root vitest include). END-TO-END VERIFIED on the ephemeral test tag
  v0.0.0-citest (run 47006060798, green after 14 fix-until-green
  cycles): the FULL battery passed in CI for the first time —
  2538 vitest tests, smoke 115, visual 32/32 byte-exact, corpus +
  staleness, e2e phases 2+3 — then the image built from the tagged
  commit, pushed to ghcr, and the release created with sbom.json and
  prerelease marking; the package carried EXACTLY the test tag (no
  vX.Y alias, latest 404 — the semver latest logic verified), and
  after verification the test tag, test release, and ghcr package
  were ALL deleted (ls-remote shows only v0.1.0…v0.3.2; the release
  404s; the package 404s). Getting there surfaced and fixed
  CI-environment facts, each documented in its commit: the battery
  runs in a pinned Debian-12 (bookworm) job container with a
  DejaVu-ONLY font inventory (freetype/fontconfig generations
  rasterize text differently — the zero-threshold visual fixtures
  are capture-environment-locked), the sandbox filesystem layout is
  reproduced via symlinks (repo at /workspace/fmd-web, FMD2 at
  /workspace/FMD2 and sibling-of-checkout, /tmp/opencode) with the
  FMD2 pin fetched from codeload at the source-constant SHA, git's
  container "dubious ownership" refusal needed safe.directory (the
  corpus staleness diff had silently degraded to --no-index
  file-vs-file), the image build restores the 7z extractor's exec
  bit (7zip-bin@5.2.0's registry tarball ships 7za mode 644), and
  two test-infra fixes landed: desktop smoke retries:1 (the
  documented search-scope load-flake class) and the search-scope
  union assertions poll for CI settle. Node 24 in CI (the certified
  toolchain — the realm-guard suite behavior is Node-sensitive).
  site-liveness.yml is untouched. No product code changes; no
  release tag was created by this change.

## [0.3.2] — 2026-11-20

The "works for real" release: live-site downloads end-to-end, FMD2
import, library file truth, site availability, covers that render, and
a paste-URL front door — plus per-host pacing, one outbound webhook,
an Attention triage screen, an inbox home for new chapters, and one
BREAKING auth change.

- **BREAKING — token-only auth** (`52166e0`, fix-ups `be654a4`,
  `f1bf8d5`): the optional-password mode is removed; the single API
  token (0.3.1's *arr semantics) is the app's only credential. Front
  the app with a reverse proxy for user authentication; scripts use
  the token. Deployments relying on `FMD_WEB_PASSWORD` must move
  authentication to the edge.
- **Live sites work end-to-end** (`4836887`, `513ddfb`): real HTTPS
  egress for the module engine (the live path previously refused
  public hosts — every live info/search/download failed in every
  deployment), a fresh connection per request (CDN idle-timeout
  parity), Duktape `ExecJS` ToString marshaling, `BeforeDownloadImage`
  module headers for hotlink-protected CDNs, and enqueue URL
  canonicalization. Proven live: a FanFox chapter downloads through
  the real pipeline to a packed file in the library with the
  downloaded marker set.
- **One hung site no longer freezes the server** (`eab3f1f`,
  `0818ec2`): module dispatch moved off the main event loop onto a
  persistent engine worker thread — a silent origin used to stall the
  whole API (Downloads page, `/readyz`) for the full 15 s request
  budget per hop; the API now stays responsive while module HTTP runs
  to its budget on the worker, and a wedged worker is recycled.
- **Import from FMD2** (`d57f156` + the `ae5fb4d` review chain):
  bring a desktop install over — upload `db.sqlite` + `config.json`
  (or a zip of the data dir), preview what maps (favorites,
  downloaded chapters, accounts, settings), then apply. Credentials
  are opt-in and never echoed back; re-import is idempotent and
  merges case-insensitively; FMD2's encrypted stores are decrypted
  with the FMD2 key.
- **Library file truth** (`99c5edd`, `26318fa`): every chapter file
  carries a stat-verified state — downloaded / missing / orphan —
  with lazy re-verification (stale entries re-check on open or
  refresh), a manual Rescan that re-links files moved within the
  library root (conservative: ambiguity surfaces as an orphan+missing
  pair for the operator, never a guess), a per-title Files listing
  (metadata only — no file contents over HTTP), and All / Missing /
  Orphans filters on the Library page.
- **Flat library layout** (`c7ee640`): series folders sit directly
  under the library root — `<manga>/<file>` — with a `[module]`
  suffix only when two sites share a title; first writer keeps the
  clean name; one-time migration for existing trees.
- **Site availability** (`b8de66f`): dead sites (parked domains,
  Cloudflare 523, DNS gone) are identified as a byproduct of real
  traffic and surfaced in Settings→Websites (Last-check status,
  filters, per-row Check) and dimmed — but never gated — in the site
  picker. No batch probing (anti-bot risk; documented deferral with a
  revisit trigger).
- **Covers render** (`70d67da`): a same-origin, module-validated
  cover proxy (CSP unchanged) with an on-disk cache — the manga hero
  and favorites (which now store and show cover thumbnails) display
  real cover art instead of the No-cover fallback.
- **Favorites composite-id + PWA install fixes** (`77b8dc7`):
  toggling auto-download on an existing favorite no longer 404s behind
  URL-decoding proxies; the web manifest is served as
  `application/manifest+json` so PWA install works.
- **UX audit P1+P2 and the favorites rebuild** (`0c306a8`,
  `ac88d9a`, `ae4b1e1`, `f4b0ed8` and their review addenda):
  back-navigation context, honest metadata nulls, a jargon gate,
  library dates, Settings wayfinding; loading skeletons, mobile and
  a11y polish, downloads/library file management; the favorites page
  rebuilt title-primary with one kebab action column.
- **Paste-URL add — the universal front door** (`4635bfc`): paste any
  series URL into the always-present box on the search home (or the
  command palette) — it resolves to its module, previews title and
  cover, and follows with a single decision (Follow, or Follow +
  auto-download); an already-followed series says so instead of
  re-asking.
- **Search scope + preferred sites** (`62dcd4e`, touch-floor fix-up
  `121ed33`): the search home
  gains a three-way scope selector — all sites (answered from the
  local catalog index with zero network), Preferred (your starred
  sites, in your order), or an explicit multi-select; catalog-less
  scoped sites are scraped live with a capped, cancellable fan-out
  and results stream in progressively; repeated queries hit a short
  TTL cache. Star sites in the picker to build the allowlist — the
  state is persisted server-side and shared.
- **Komga/Kavita scan target** (`168787c`): packed chapters carry a
  `ComicInfo.xml` (metadata written into the archive for scanners —
  never parsed or displayed by the app), the chapter filename
  template is frozen to the numbering-first form, and a release gate
  bans guessing comic numbers from titles; the library is a clean
  scan target by construction.
- **Pipe health — pacing, retry backoff, missing-chapter check**
  (`83b7f0d`): favorites checks and download jobs against the same
  site are spaced by a per-host pacer (concurrent work never bursts
  one origin; different sites proceed in parallel); failed downloads
  retry on an exponential backoff with jitter, capped at 24 h — the
  retry state stays visible while the queue slot is freed for other
  work; and each favorite's menu gains "Check missing chapters", a
  report of chapters you have downloaded that the live site list no
  longer contains (FMD2's FCheckMissing parity; report-only — the
  downloaded ledger is never rewritten).
- **Single outbound webhook** (`98915be`, gate remediation `e6415a8`):
  the pipe's push half — ONE generic JSON POST destination (url +
  optional secret + per-event-class toggles, verified with a
  test-send action). Event classes: `chapter.downloaded` (per
  finalized chapter), `favorites.digest` (one summary per completed
  check sweep), and `failure.digest` (per-site check failures
  coalesced into 15-minute windows — a dead site with 50 favorites
  produces ONE entry, never 50). With a secret, every attempt carries
  an `X-FMD-Signature` HMAC-SHA256 header; delivery is fire-and-forget
  with 2 retries then drop — advisory, the inbox stays the source of
  truth. Bridge to chat/push services yourself; a grep gate keeps
  per-channel adapter code out of the tree.
- **Triage surface: one Attention screen** (`1679ca6`): failed
  downloads grouped by cause — site down (the availability record
  join), anti-bot, rate limited, other — never per-chapter noise, each
  group with a paced Retry all that funnels through the same per-job
  retry path the downloads tab uses (per-host pacing applies to
  retries exactly as to fresh work). Availability dims and explains
  but never gates an action; a healthy state celebrates doing nothing.
  Reachable from primary nav on desktop and mobile (`GET /api/triage`,
  `POST /api/triage/retry`; failed rows carry a typed `failureKind`).
- **Inbox home: the new-chapters feed** (`22b4192`, remediation
  `790eebf`): Home becomes a reverse-chronological feed of what
  arrived — one row per detected new chapter with per-chapter seen
  state, one shared caught-up action, and a rolling 30-day archive.
  Seen state is server-side (single-user instance): caught up once,
  caught up everywhere. `#/browse` keeps every existing deep link
  working (`GET /api/inbox`, `POST /api/inbox/ack`,
  `POST /api/inbox/caught-up`).
- **Diagnosability and ops** (`6beb4d5`, `b83db04`, `a7635ef`,
  `359c20a`): `net_problem` errors now name the upstream cause (a
  timeout, a parked domain's 405) instead of failing silently; the
  global proxy editor is an inline-expand box in Settings→Websites; a
  weekly site-liveness workflow downloads one chapter per site and
  flags three-warn sites; the post-0.3.2 product direction is
  recorded in `docs/DESIGN-NORTHSTAR.md`.

Version string: like 0.2.0/0.3.0/0.3.1, the workspace `package.json`
version stays at `0.1.0` — release identity lives in the annotated git
tag and the GitHub release.

[0.3.2]: docs/RELEASE-NOTES.md

## [0.3.1] — 2026-11-18

Hotfix plus websites-registry polish on top of 0.3.0. Two stories:

- **v0.3.1 hotfix** (`7442b5f`): all-sites union search no longer 500s
  when an upstream module ships a typo'd catalog id — offending modules
  are gracefully excluded from the union; `/api/info` accepts
  host-relative catalog links, joining them against the module
  `RootURL` (FMD2 `MaybeFillHost` parity) — fixes series pages failing
  to load when reached from search/catalog; the API token is fully
  decoupled from password auth with *arr semantics — auto-generated on
  first boot, rotates whenever auth is switched off, credential gate
  keys on the password only, websocket open when password auth is off,
  making reverse-proxy (authelia/authentik) deployments first-class;
  Settings→API always renders; Accounts lists enabled sites only; a
  real-server/real-client contract test covers `/api/info` (closing
  the mocked-e2e drift seam); runbook §API-token and `docs/API.md`
  updated.
- **Settings→Websites rebuild** (`ee88e78`): faceted module registry —
  language chips (with `-Scanlation` collapsed), H-status, and
  needs-setup / AccountSupport filters with live counts; global
  enable-all/disable-all scoped to the active filter; proxy editor
  collapsed into a drawer; language distribution visible at a glance;
  union-spec race fix.

Version string: like 0.2.0/0.3.0, the workspace `package.json` version
stays at `0.1.0` — release identity lives in the annotated git tag and
the GitHub release. Releases 0.2.0 and 0.3.0 are documented in their
GitHub release notes and annotated tags.

[0.3.1]: docs/RELEASE-NOTES.md

## [0.1.0] — 2026-11-15

First release: a Dockerized web rebuild of FMD2 that runs FMD2's Lua
site-module ecosystem and FMD2-DB catalogs unchanged (DESIGN.md v5).

Highlights:

- **Module engine**: Lua 5.4 via wasmoon, one engine per worker thread;
  417-file FMD2 `lua/` tree sweeps at a **98.8% register rate** (454
  modules) with per-file error isolation and SHA-gated module-state
  persistence.
- **Corpus parity**: 912/912 (100%) seed-corpus replay pass rate vs the
  FPC ground-truth oracle; the gate floor is ≥99% with zero
  undocumented mismatches (`docs/COMPAT.md` is gate-regenerated and
  byte-stable).
- **Shims**: full §5.4 HTTP surface (cookies, SOCKS, compression,
  rate limits), TXQuery §5.6 (incl. fill-a-list overloads + chained
  member steps), crypto (libsodium X25519/SecretStream + node P-256 +
  AES suite), Duktape `ExecJS` with jailed CommonJS loader, protobuf
  `pb` shim (MangaPlus), PCRE2, gzip, imagepuzzle, protoc.
- **Web app**: React SPA (Browse/Latest/Search, Manga detail with live
  info, Downloads with WS progress, Favorites, Settings incl. proxies,
  bootstrap banner and per-module capability badges) served by the
  Fastify API server; OpenAPI snapshot-drift gated.
- **Download pipeline**: lane-limited job engine (SQLite-backed queue),
  per-site limiters, chapter pipeline → streaming packers (ZIP/CBZ,
  D16 disk-backed 512 MB/job budget), library with FMD2-faithful
  filename semantics (D5 Windows-desktop parity + `FMD_NORMALIZE_PATHS`
  opt-out), downloaded-chapters dedupe parity.
- **Ops**: non-root container, digest-pinned base images
  (`docs/docker-pinning.md`), `/healthz` + `/readyz` healthcheck,
  SIGTERM bounded drain (≤30 s, flush-logged, exit 0), D20 first-run
  bootstrap (auto module+catalog sync, `FMD_BOOTSTRAP_DISABLE=1` opt
  out), §5.11 opt-in browser sidecar profile (FlareSolverr),
  WS backfill ring (D19) + slow-consumer gap markers (D21).

Quality gates at release:

- `scripts/ci.sh` full gate green: contract:check → lint → typecheck →
  test (1597 unit+integration) → corpus 100% → e2e phase-2 → e2e
  phase-3 (recorded: `docs/ci-gate-0.1.0.log`,
  summary: `docs/RELEASE-NOTES.md`).
- Known-broken set published in-app (`/api/modules` capability flags +
  Settings badges) and in the release notes (83 modules across 3 flag
  groups).

Details, decision-by-decision implementation status (D1–D21), and the
full known-broken list: `docs/RELEASE-NOTES.md`.

[0.1.0]: docs/RELEASE-NOTES.md
