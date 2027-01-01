# Release notes — fmd-web

## 1.0.0 — 2026-12-31

**Released:** 2026-12-31 · **Tag:** `v1.0.0` (annotated, after
`v1.0.0-rc1`, `v1.0.0-rc2`, `v1.0.0-rc3` and the pre-tag audit) ·
**Commits:** `v0.7.0..v1.0.0` (PRs #43, #45, #47, #49, #51–#68, #70,
#72–#75, #77 and #79)

The first stable release. In December 2026 fmd-web went from 0.4.4, an
app that was open to its whole LAN, to a self-hosted FMD2 you can follow
a series with and walk away from:

- **0.5.0** made the pipe safe and correct when nobody is watching: a
  required reverse proxy, write-only secrets, fail-closed outbound
  traffic, and 17 correctness fixes found by six TLA+ models.
- **0.6.0** made it last: a portable data dir, webhook alerts for new
  chapters and failed downloads, and every outbound path through the
  proxy and the allow-list.
- **0.7.0** made the UI and API honest: real failure causes, durable
  alerts, a search walk that ends, secrets sealed at rest, and XPath
  parity with FMD2.
- **1.0.0** closes the gaps the 1.0 readiness audit found on top of 0.7.0
  (below).

"1.0" has a fixed meaning here: safe in the documented deployment,
hands-off correct across restarts, durable settings and a data dir you
can copy as a backup, failures reported truthfully (also without the
UI), site health checked every week, and CI gates that do not hide
flakes. Per-fix detail is in `CHANGELOG.md` `[1.0.0]` (since 0.7.0) and
in the sections below for each earlier release.

### Highlights, 0.4.4 → 1.0.0

- **Safe by construction (0.5.0).** The app accepts connections only from
  loopback and `FMD_TRUSTED_PROXIES`, checks the `Host` against
  `FMD_PUBLIC_ORIGIN`, refuses cross-site writes and WebSockets, cannot
  be framed, and never returns a stored secret. The repo compose puts
  Caddy in front on `127.0.0.1:8080`, and LAN or internet exposure goes
  through an overlay that requires single sign-on.
- **Outbound fails closed (0.5.0, 0.6.0).** Every site request, module
  and catalog sync, FlareSolverr solve and webhook delivery goes through
  the global proxy and the allow-list. A dead proxy fails the request
  instead of going direct. Unlisted private IP literals are refused on
  every hop.
  On a direct hop, a hostname whose DNS answer is a private address is
  refused too. With a proxy set, the proxy resolves the hostname, so a
  name that resolves to a private address is not refused before the
  hop: use a proxy that cannot reach private ranges.
- **Follow and walk away (0.5.0–1.0.0).** A new favorite seeds its
  current chapters as known, every check reports exactly the new
  chapters once, a crash never downloads a chapter twice, a hung
  download is aborted by a watchdog, and the scheduler can no longer
  stop silently (0.7.0 and 1.0.0).
- **Your data dir is the backup (0.6.0).** Library paths are stored
  relative to the data dir, so a cold copy boots at any path or host and
  serves every file.
- **Alerts without opening the UI (0.6.0–1.0.0).** Webhook events for new
  chapters, failed downloads (grouped per site), check failures, the
  favorites digest and, new in 1.0.0, a stopped scheduler. Open alert
  windows survive a restart. `GET /api/metrics` exposes the same state
  to Prometheus.
- **Truthful failures (0.6.0, 0.7.0).** Typed failure causes on jobs and
  webhooks, the failing hop in download errors, "proxy unreachable"
  instead of "every site down", and check failures in Attention with a
  Retry.
- **Secrets sealed at rest (0.7.0).** Proxy passwords, site cookies and
  the webhook secret are AES-256-GCM sealed in `app.db`, as module
  accounts already were.
- **FMD2 parity (0.5.0–0.7.0).** The same Lua modules and FMD2-DB
  catalogs, unchanged: `MaxConnectionLimit`, module options, liberal
  `json()`, XPath collation and attribute order as in FMD2. The corpus
  gate stays at 915/915 against the FPC oracle.
- **A UI for people and an API for scripts (0.6.0, 0.7.0).** One
  vocabulary (Follow, Download, Adult), an Inbox grouped by series, WCAG
  AA contrast and no serious or critical axe violation in the
  mobile/accessibility suite (390, 360 and 1280 px, both themes), a
  served OpenAPI document, pagination that runs to the end and typed 4xx
  errors.
- **Honest gates.** Every PR runs the full 14-gate battery on amd64
  (visual included) and builds the image and the compose stack. The x64
  V8 crash is mitigated, not retried away.

### New in 1.0.0 (since 0.7.0)

- **The favorites scheduler cannot stop silently any more (story 68,
  story 72).** A database error while the scheduler reads the favorites
  list is retried every 60 s and logged once per outage. A warning, a
  metric (`fmd_favorites_scheduler_stalled` and two more) and a new
  webhook pair, `health.degraded` / `health.recovered` (`cause`
  `scheduler_stalled` or `db_unavailable`), report a scheduler that ran
  no check for 3 × the check interval. An open `failure.digest` window
  is kept across a restart, like `job.failed`'s.
- **Site health is checked every week again (story 70).** The weekly
  site-liveness run had never finished; it died of a heap overflow in
  MangaDex's catalog listing. Each site's listing now runs in its own
  bounded process. The proof dispatch checked all 454 sites in 66 min
  (34 ok, 82 warn, 0 failed, 338 skipped with a reason). A site whose
  every attempt met an anti-bot challenge is reported as **blocked**
  (story 73).
- **MangaKatana works on upgraded data dirs (story 73).** A data dir that
  never saved MangaKatana's *Server preference* is moved once to
  Server 2, the server that serves images; a saved choice is kept.
- **Security: `ws` 8.23.4 (PR #60).** The WebSocket library behind
  `/ws` fixes two high-rated denial-of-service advisories
  (GHSA-rx28-c24h-x234, GHSA-w7p6-25gg-jppr). The moderate
  `glob`/`minimatch` advisories via `archiver` remain (no patched glob
  10 exists).
- **MangaPill covers load (story 61).** `/api/cover` also fetches a cover
  url that the module itself returned, from any host.
- **Accessibility (stories 67, 71, 76).** No axe violations on empty
  pickers or in the command palette, 24 px toggles everywhere in Settings
  and the first run, and a "preferred site" star that reaches 3:1 in the
  light theme and stays a full-size target (at least 44 px tall) on every
  site-picker row.
- **Phones and screen readers (stories 77, 78; after `v1.0.0-rc1`).**
  The command palette's result list no longer points screen readers at a
  filtered-out option, and every dialog is capped at the screen height
  and scrolls, with its buttons on screen and at least 44 px tall on
  touch screens (narrow-screen leftovers: Known issues).
- **Dialogs and keyboard focus (stories 80, 81; after `v1.0.0-rc2`).**
  Only a dialog's content scrolls and its buttons sit below it, so a
  control reached with Tab is never hidden under them and "Check mapping"
  in Transfer site is never covered. The Close button stays in its
  corner. In Import list the entry report is a labelled scroll region
  you can reach with Tab, and a long file name truncates instead of
  scrolling the dialog sideways. The palette's Close no longer covers the
  search box.
- **Library (story 63).** A chapter in the downloaded list that this
  server never stored a file for (FMD2 history, a transfer) reads **no
  file recorded** instead of a red `missing`, and a download after a site
  transfer goes into the series' existing folder.
- **The '/' search shortcut works from the first moment (story 74).**
- **Acceptance workflow (story 65).** `.github/workflows/acceptance.yml`
  runs the README quickstart, the SSO overlay for every `FMD_AUTH` value,
  upgrades from published images, a volume backup and restore, and a
  45-minute hands-off soak against an image. The bundled Caddyfile drops
  client-sent SSO identity headers.
- **Contributors: changelog fragments (story 60).** A change adds
  `changes/unreleased/<slug>.md` instead of editing `CHANGELOG.md`
  (`CONTRIBUTING.md`).

### Supported deployment

- **The published image** `ghcr.io/lenaxia/fmd-web:v1.0.0` (also
  `:v1.0` and `:latest`), **linux/amd64**, run with the repo's
  `docker/compose.yml` or the README's two-container `docker run` form:
  the app port unpublished, Caddy in front on `127.0.0.1:8080`,
  `stop_grace_period: 30s` (`--stop-timeout 30`), `--init`, a volume at
  `/app/data`.
- **LAN or internet:** only through `docker/compose.public.yml` (a DNS
  name with automatic TLS, `FMD_PUBLIC_ORIGIN` and `FMD_AUTH` =
  `authelia`, `authentik` or `oauth2-proxy`; Docker Compose ≥ 2.24.4),
  or behind your own proxy with SSO in front, `FMD_TRUSTED_PROXIES` and
  `FMD_PUBLIC_ORIGIN` set (`docs/REVERSE-PROXY.md`). fmd-web has no login
  of its own: an exposed proxy without SSO hands the instance to anyone
  who reaches it.
- **Set in production:** `FMD_WEB_SECRET` (seals module accounts and
  settings secrets; without it the key lives in `<dataDir>/secret.key`),
  and `FMD_HTTP_ALLOW_HOSTS` (the image and compose default `*`: any
  public host).
- **Backups:** a cold copy of the whole data dir after the app has
  exited, or the live-backup loop in `docs/runbook.md`. Keep `secret.key`
  with `app.db`, and the environment with both.
- **Also works, not the supported path:** the process twin from a
  checkout (Node ≥ 22.19, the image uses Node 24; `npm run build && npm
  run build -w @fmd/web`), arm64 builds from source (no published arm64
  image; the visual baselines are amd64-only), and the FlareSolverr
  sidecar (`--profile browser`, for Cloudflare-challenged sites).
  `FMD_ALLOW_DIRECT=1` is for throwaway tests only.

### Upgrading to 1.0.0

**First, from any version: stop the app, wait for it to exit, and take a
cold copy of the whole data dir** (`cp -a`: `app.db` with its `-wal`,
`secret.key`, `health-episodes.json`, everything). **That copy is your
rollback.** The upgrade is one-way from 0.5.x and 0.6.x (see below), and
1.0.0 adds no downgrade path.

**How:** pull the new image and recreate the container (`docker compose
pull && docker compose up -d`). `:latest` moves to 1.0.0 and `:v1.0` is
the new minor alias; there is **no `:v1` tag**, so pin `:v1.0.0` or
`:v1.0`. Process twin: Node ≥ 22.19 now, and run both builds after the
pull (`npm run build && npm run build -w @fmd/web`).

You can upgrade straight to 1.0.0. The one-time steps are boot steps
that look for the old state, not version gates, so an older data dir
gets every step it is missing on its first 1.0.0 boot. How much of this
is tested:
- **0.6.x → 1.0 code:** end to end in the acceptance workflow's
  `upgrade` job (run 52819537083: the published v0.6.0 image with seeded
  settings, webhook and secret, a favorite, a finished download and a
  proxy password, upgraded to an image built from main `c0537d8` plus
  PR #49): additive-only state, no refetch, no plaintext secret left,
  the old secret still signs. The release-candidate run repeats it from
  v0.6.0 and v0.7.0 against the `v1.0.0-rc1` image.
- **0.5.x → 0.6.0 → 0.7.0:** end to end in the 1.0 acceptance dry run.
- **0.4.x → 1.0.0:** a real 0.4.4 `app.db` boots on 1.0.0 and its
  favorites are seeded (`server/test/runtime/favorites-upgrade-seed.test.ts`,
  and a 1.0.0 boot on that db in the release check). **A whole 0.4.x or
  0.5.x data dir straight to 1.0.0 has not been run end to end**; with a
  large library, keep the cold copy until a rescan comes back clean.

Read the steps for your version **and every newer one**: 0.4.x users
read all four parts.

#### From 0.7.x

Nothing is required. You may notice:

1. **Webhook: a new event class, on by default (story 72).** A
   configured webhook starts receiving `health.degraded` and
   `health.recovered` right after the upgrade: a stored webhook config
   without the new `health` switch reads it as on. One pair per episode,
   `cause` `scheduler_stalled` (no scheduled check for 3 × the interval)
   or `db_unavailable` (3 scheduler passes in a row could not read the
   favorites). A receiver that switches strictly on `event` must ignore
   events and keys it does not know; to turn them off, untick
   "Scheduled checks stopped or recovered" in Settings → Webhook or send
   `"events": {"health": false, …}` with `PUT /api/settings/webhook`.
   The open episode is kept in a new data-dir file,
   `health-episodes.json`; back it up with the rest of the dir.
2. **`failure.digest` survives a restart (story 72).** An open window is
   stored in `app.db` (`webhook.failureDigestWindows`) and sent after the
   restart, at most once, instead of being dropped.
3. **MangaKatana's server preference (story 73).** On any upgraded data
   dir (from 0.4.x to 0.7.x) where no *Server preference* was ever
   saved, the first boot stores Server 2 (log line `settings: migration
   mangakatana-svrpref-server2 …`, recorded once in `app.db`
   `modules.option-migrations`). A saved choice, Server 1 included,
   stays; the startup log then says to switch it to Server 2 by hand if
   MangaKatana downloads fail (story 75). A fresh 1.0 install, which is
   seeded with Server 2 at its first run, logs `settings: migration
   mangakatana-svrpref-server2 — … already stored (1); kept` once at its
   second boot: harmless, nothing changes.
4. **Library file states (story 63).** `GET /api/library/title-files`
   gains the state `ledger_only` (a chapter in the downloaded list with
   no file this server stored); `missing` now always means a stored file
   is gone. A client that switches exhaustively on the state must handle
   it. A series that 0.7.0 split into `<title>` and `<title> [<site id>]`
   after a site transfer keeps both folders; new downloads go to the
   first. To merge them, follow `docs/runbook.md` "Library: a series
   split into two folders".
5. **SSO through the bundled Caddy (story 65).** `docker/Caddyfile` now
   drops client-sent `Remote-*`, `X-Authentik-*` and `X-Auth-Request-*`
   headers before the SSO snippet. Pull the new `docker/` files with the
   image. With your own Caddy, add the same three `request_header` lines
   before `forward_auth`. With oauth2-proxy, set
   `OAUTH2_PROXY_WHITELIST_DOMAINS=<your host>` so users land back on
   the page they asked for after login (`docs/REVERSE-PROXY.md`).
6. **Process mode only: Node ≥ 22.19.** `engines.node` is now
   `>=22.19.0` (was `>=20.10`; undici 8 needs 22.19). npm only warns on
   an older Node, so upgrade Node first. The image runs Node 24 and is
   not affected.
7. **`FMD_FAVORITE_INTERVAL_MS` below one minute (story 75).** It is now
   clamped to 1 min with a startup warning. Before, a value under 30 s
   rounded to 0 minutes and silently turned scheduled checks off. A value
   saved in Settings → Favorites checks still wins over the variable.
8. **Prometheus:** new series `fmd_favorites_scheduler_stalled`,
   `fmd_favorites_scheduler_last_check_timestamp_seconds` and
   `fmd_favorites_scheduler_list_failures`; alert on
   `fmd_favorites_scheduler_stalled == 1`. It also turns to 1 when the
   database fails from the moment the app starts (story 75).

#### From 0.6.x

Do the 0.7.x part above, and first:

1. **Secrets are sealed at the first boot.** Proxy passwords, per-site
   cookie strings and the webhook signing secret are sealed in place
   (`enc1.…` values) with `FMD_WEB_SECRET`, or with a new
   `<dataDir>/secret.key` when it is unset, and the old plaintext is
   scrubbed from `app.db` and its WAL. **Back up `secret.key` with
   `app.db`.** Backups taken before the upgrade still hold the plaintext:
   delete or re-encrypt them, or rotate the proxy password and webhook
   secret. **0.6.x cannot use a sealed data dir** (it reads `enc1.…` as
   the password): roll back with the cold copy. Details: the 0.7.0
   "Upgrading from 0.6.0" note 1 below.
2. **Scheduled checks keep running.** 0.6.x could stop checking
   favorites for good, without a log line, when a wake timer fired 1 ms
   early (about 1 in 10 long timers; story 66, fixed in 0.7.0). If your
   checks had stopped, the first 1.0.0 check of each favorite reports
   everything published since its last check as new: expect a larger
   first digest and, with auto-download on, those downloads. To watch
   for a stall from now on, see 0.7.x notes 1 and 8.
3. **Authentik SSO recipe (security, story 64).** If you use
   `FMD_AUTH=authentik` or copied any SSO snippet, take the new
   `docker/caddy-auth/` or follow the 0.7.0 "Security" upgrade note
   below: the 0.6.0 Authentik snippet let a LAN client pick another
   Authentik application by `X-Forwarded-Host` and skip sign-in.
4. **Scripts:** `GET /api/favorites` gains `unseenCount` (what the badge
   counts); a search cursor saved by 0.6.x is a typed `400` (start the
   search again), and an expired one is `409` `restart_search`. XPath
   now compares strings like FMD2, so a module can return more or
   different chapters or pages than on 0.6.x. AVIF pages are saved again,
   and PDF refuses them. The rest is in the 0.7.0 section below.

#### From 0.5.x

Do the 0.6.x and 0.7.x parts above, and first:

1. **One-way data-dir migration.** The first boot converts the absolute
   library paths 0.5.x recorded into paths relative to
   `<dataDir>/library` (log line `library_path_migration`). Nothing on
   disk moves. **0.5.x cannot read a converted dir**: roll back with the
   cold copy, put back at the path 0.5.x ran at (`docs/runbook.md`,
   "Upgrading a v0.5 data dir — ONE-WAY").
2. **Stop grace 30 s.** Add `stop_grace_period: 30s` to your own compose
   file, `--stop-timeout 30` to `docker run`, or
   `terminationGracePeriodSeconds: 30` in Kubernetes.
3. **Webhook:** `chapter.new` and `job.failed` (and, from 1.0.0,
   `health.*`) start right away on a configured webhook, deliveries now
   go through the global proxy, and a LAN receiver must be reachable
   from that proxy.
4. **Outbound:** with `FMD_HTTP_ALLOW_HOSTS=*`, a private IP literal is
   refused, and so is a hostname that resolves to a private address on
   a direct hop; name a LAN site exactly in the allow-list. With a proxy
   set, the proxy resolves hostnames, so only IP literals are refused
   before the hop. FlareSolverr's port is no longer published.
5. **Starter catalogs:** an upgraded dir is recorded as bootstrapped and
   gets no new starter catalog; install MangaKakalot or MangaNato from
   Settings → Sites if you want them. MangaKatana is moved to Server 2
   unless you saved a choice (0.7.x note 3).
6. **Process mode:** `web/dist-web` is no longer in the repository; run
   `npm run build && npm run build -w @fmd/web` after every pull.
7. API changes for scripts (truthful ids, pagination to the end, 400
   instead of 500 for bad requests, typed sync failures, `failureCause`,
   the `blocked` availability): the 0.6.0 section below.

#### From 0.4.x

Do the 0.5.x, 0.6.x and 0.7.x parts above, and first move the app behind
a reverse proxy. **This is the one step that breaks a 0.4.x setup:**
0.4.x published port 3000 to every interface; 1.0.0 answers other peers
with `403 untrusted_peer`. Pick one shape (`docs/REVERSE-PROXY.md`):

1. **Repo compose, this machine only.** Replace your compose file with
   the 1.0.0 `docker/compose.yml` (or the README install form), keep the
   data volume, and `docker compose up -d`. Caddy now listens on
   **`127.0.0.1:8080`** and the app port is not published: move
   bookmarks, uptime checks and scripts from `host:3000` to
   `http://localhost:8080`. The API token stays the same.
2. **LAN or internet.** Add `-f docker/compose.public.yml` and set
   `FMD_SITE_ADDRESS` (a DNS name gets automatic TLS),
   `FMD_PUBLIC_ORIGIN` (the URL people type) and `FMD_AUTH`
   (`authelia`, `authentik` or `oauth2-proxy`). The overlay refuses to
   start without all three, and `FMD_AUTH=none` answers 403.
3. **Your own proxy (Traefik, nginx, Caddy, an ingress).** Stop
   publishing the app port, set `FMD_TRUSTED_PROXIES` to the proxy's
   address, CIDR or container name, and set `FMD_PUBLIC_ORIGIN` (the app
   exits at boot, code 2, without it). A host proxy in front of
   `-p 127.0.0.1:3000:3000` connects from the bridge gateway (usually
   `172.17.0.1`), not from 127.0.0.1. Pass the original `Host` (or
   overwrite `X-Forwarded-Host` from `$host`, never from `$http_host`),
   support WebSocket upgrades on `/ws`, and allow 100 MB uploads.
4. **Check:** the UI loads through the proxy; `curl
   http://<host>:3000/` from another machine gets no answer, or a 403;
   `/healthz` reads `1.0.0`. A `421 misdirected_request` means
   `FMD_PUBLIC_ORIGIN` does not match the URL; `403 cross_origin` means a
   browser on another origin.

Then, also from 0.4.x:

5. **No iframes.** Every response carries `X-Frame-Options: DENY` and
   `frame-ancestors 'none'`; dashboard iframe tiles show a blank panel.
   Use a link tile.
6. **Secrets are write-only** in the API (`passSet`, `secretSet`, and
   from 0.7.0 `passState` / `secretState`).
7. **Favorites from 0.4.x are seeded once.** 0.4.x stored no known
   chapters for a new favorite. The first check after the upgrade stores
   the site's current list as known and reports 0 new, instead of the
   whole backlog. Download an older backlog from the series page. This
   is checked on a real 0.4.4 `app.db`
   (`server/test/runtime/favorites-upgrade-seed.test.ts`).
8. **Check these settings:** `FMD_HTTP_ALLOW_HOSTS` defaults to `*` in the
   image and compose (set a list to keep egress narrow); a favorite with
   an absolute save-to fails its downloads until you make the path
   relative to the library root; settings an earlier version lost on
   restart must be set once more. The full 0.4.x list is in the 0.5.0
   section below.

### Known issues

Checked against main `9ccaa21` (code reads, the readiness audit, the
evidence of each 1.0 story and the #76/#78 review sweeps). Fixed since
0.7.0 and removed from this list: MangaPill covers (story 61), a
`failure.digest` window dropped at shutdown (story 72), MangaKatana
Server 1 on upgraded data dirs (story 73).

**Sites and modules**
- **MangaKakalot and MangaNato chapter pages are challenged from
  datacenter networks (environment, story 73).** Search, catalog and
  chapter lists work; their chapter pages answer a Cloudflare managed
  challenge to datacenter IPs, so downloads fail with the `antibot`
  cause ("Anti-bot" in Attention) and their info pages have no title.
  The same network gets their home page and chapter-list API with 200,
  and a plain `curl` with a desktop Chrome User-Agent is challenged the
  same way (checked 2026-12-30 from an AWS address), so the IP is the
  trigger, not the request. FMD2 stops at the same challenge: its
  Cloudflare bypass needs FlareSolverr for this challenge
  (`lua/websitebypass/cloudflare.lua:156-238`) and ships with it off.
  From a residential connection, or with the FlareSolverr sidecar, they
  may work; otherwise use another site. MangaKatana, the third starter, downloads.
- **Known-broken modules: the same set as 0.1.0.** 83 of 454 modules
  carry a known-broken flag (`madara.run_html_load` 76,
  `webdriver.bypass` 4, `fmd.subprocess` 3), shown in-app
  (`known_broken_flags` on `/api/modules`, Settings badges). 5 of 417
  Lua files fail to register (JapScan, MangaPlus, Shakai, acqqcom,
  dm5); the first-run log names them.
- **Site-liveness has not had a green scheduled run yet.** Every
  scheduled run before the story-70 fix failed (the last, 52327837500,
  died after 73 min). The fix was proven by a manual dispatch,
  52788336034, which went green. The first scheduled run with the fix is
  due on Mon 2027-01-04 06:00Z, after this release.
- **Site-liveness skips many sites.** A site whose directory listing
  fails or does not end within 120 s is `skipped` for the week, with the
  reason in the report: 338 of 454 in the proof run. MangaDex walks its
  whole catalog and is skipped every week, never checked. A site that is
  challenged every week stays `blocked` and never becomes `failed`.
- **A green site-liveness run means the check ran, not that every site
  works.** The job fails only when the harness itself fails (a crash, a
  timeout, setup, build or the state commit); a site in `warn` or
  `blocked` does not turn it red. On the rc1 run (dispatch 53010167208),
  81 of the 116 sites checked were in `warn` (none of up to 3 random
  series downloaded a chapter that week), 34 were `ok` and 1 `blocked`.
  Per-site health is in the state files the scheduled run commits to
  `main`. In `server/tools/sitecheck/liveness.json`, read each site's
  `lastOutcome` (this week: ok, warn, blocked or skipped) and
  `lastChecked`, not `status` alone: a skipped site keeps its previous
  `status`, which is `ok` for a site never checked, so on rc1 372 of the
  454 entries read `ok` but only 34 downloaded a chapter (338 were
  `ok` with `lastOutcome: skipped`, MangaDex among them). `status` is
  the week-over-week flag: ok, warn, failed after 3 warn weeks, or
  blocked, with `lastError`. `liveness.report.json` has that run's
  `outcome` per site (including `not-run`) and the skip reason. The first
  scheduled run on `main` creates both files; each run also uploads them
  as the `site-liveness-<run id>` artifact (kept 30 days) on the Actions
  page.
- **XPath differences left:** `node-name()`, and `name()` over JSON
  values, still differ from FMD2.
- **The 60 s module event deadline is applied after the event returns.**
  A module event that hangs (an endless directory walk, a stuck login) is
  not interrupted at 60 s; the engine reports the overrun when the event
  ends. Downloads are still aborted by the 10-minute lane watchdog
  (`FMD_DOWNLOAD_STALL_TIMEOUT_MS`).
- **A connection wait holds an engine thread.** With a low
  `MaxConnectionLimit`, a module request waiting for a free connection
  holds its engine thread, so other sites' info and search requests can
  wait behind it.
- **Anti-bot clearance is not kept across a restart** (TLA+ EngineState
  F8): the first request to a challenged site after a restart solves
  again.
- A changed module option applies to the next module request; a manga
  page fetched in the last minute comes from the 60 s info cache.

**Phones (320–390 px wide, and held sideways)**
- At 320 and 360 px the dialog's Close button (X) can cover the last
  word of a long title, such as "Import favorites list".
- The confirm dialogs (delete a download, a Library file or a favorite,
  disable all sites, delete completed) reach the screen edges at 320 and
  360 px instead of keeping a 16 px margin.
- On a phone held sideways (about 768 px wide or more), controls other
  than a dialog's buttons and its Close keep desktop sizes: 32–36 px
  tall (for example "Check mapping" and the site options in Transfer
  site, "Choose list file" in Import list, and the top navigation). They
  meet the WCAG AA 24 px minimum, not 44 px.
- In Settings → Accounts on a phone held sideways, the Add account form
  keeps desktop sizes: its fields, Show password, Save, Check login and
  Cookies… are 28–36 px tall (the Add account button itself is 44 px).
- In Import list on a short landscape screen (740 × 360), the Import
  report is taller than the dialog body, so while it has keyboard focus
  part of it is cut off; scroll the dialog to see the rest.

**Upgrades**
- A fresh 1.0 install logs the MangaKatana migration line ("already
  stored (1); kept") once at its second boot (0.7.x note 3): harmless.
- **An interrupted 0.5.0 first run is adopted as bootstrapped (low).**
  Install the missing starter catalogs from Settings → Sites.
- **Upgrade-seed residuals (low, 0.4.x only).** A 0.4.x favorite whose
  series had no chapters at the upgrade keeps its seed marker until a
  check sees a non-empty list, and that check marks those chapters as
  known (not announced, not auto-downloaded). A chapter dropped from the
  first listing while a new one appeared is reported once when it comes
  back. Download such chapters from the series page.
- **Old backups hold plaintext secrets** (0.6.x and older). A lost
  `secret.key` (or a changed `FMD_WEB_SECRET`) leaves the sealed settings
  secrets unreadable until the key is back.
- A series that 0.7.0 split into two folders after a site transfer stays
  split until you merge it by hand (runbook).
- **0.4.x and 0.5.x data dirs straight to 1.0.0 are not tested end to
  end** (see "Upgrading to 1.0.0"); keep the cold copy.

**Alerts and API**
- **`health.*` alerts have limits (story 72).** If `app.db` cannot be
  *opened* at boot, the process exits before the scheduler starts and no
  webhook is sent: watch the container's restarts. `db_unavailable`
  covers a database that opens but whose reads fail. If the data dir is
  not writable, an open episode is kept in memory only and can be
  announced again after a restart. An episode that opened while the
  `health` switch was off (or no webhook URL was set) is still recorded,
  so turning the switch on can send a `health.recovered` with no
  `health.degraded` before it. The events are not sent on `/ws`.
- **Webhook delivery is lossy outside proxy outages.** With no global
  proxy set, a delivery whose receiver fails is dropped after 3
  attempts. With a proxy set, every delivery that fails on the proxy is
  held (100 events, 24 h each), and that includes a receiver that is
  down behind a *working* proxy (the proxy reports the failed connect;
  this errs on the safe side). A crash during a held redelivery or an at-boot alert
  send loses that one event. The inbox, Attention and `GET
  /api/jobs?state=failed` stay the source of truth.
- A proxy-caused download failure is `failureCause: "network"` in the
  `job.failed` webhook but grouped under the proxy in Attention (a
  documented divergence: the webhook carries the job's stored cause).
- A `job.failed` window sent at boot, before the module registry loads,
  may lack `siteName` (`moduleId` is there).
- A very long search walk can push other clients' cursor positions out
  of the 32 MiB walk store sooner; they get `409 restart_search`.
- *Seen all* on a very large Inbox is acked in chunks of 500; if a later
  chunk fails, the UI says "failed" although the first chunks were acked.
  A retry is safe.
- A catalog whose `numchapter` column holds text answers `500` from
  response validation (malformed FMD2-DB uploads only).

**Security and deployment**
- **The app cannot be embedded in an iframe** (by design since 0.5.0).
- **The SSO recipes are untested against a live identity provider.** The
  Caddy snippets run against stub auth servers in CI and the acceptance
  workflow; the nginx recipes run against the same stub in CI; Traefik
  was run by hand only. Verify that an unauthenticated request does not
  reach the app.
- **No Public Suffix List.** Redirect credential scoping and the cover
  proxy treat private suffixes such as `github.io` as one site.
- **`[::1]` with an empty allow-list** is refused while `127.0.0.1` and
  `localhost` are allowed; list it to use it.
- **x64 V8 crash (nodejs/node#67556, open upstream, mitigated).** The
  server and, since 1.0.0, the site-liveness harness run with
  `--wasm-wrapper-tiering-budget=2147483647` (logged at boot). If a
  process still dies with `Check failed: jit_page.has_value()` or `Mutex
  corrupt`, let the container restart and report it.
- No published arm64 image.

**Formal and CI (contributors)**
- TLA+ FavoritesPipe F14 (benign): a manual missing-chapter check can
  run alongside a scheduled check of the same favorite. The
  FavoritesPipe model does not represent timer early-fire, which is how
  the story-66 stall escaped it.
- The release workflow does not run the compose stack itself: `ci.yml`
  does on every PR and main push, and the acceptance workflow is a
  manual run.
- The `mangafoxwatermark-shim` chromium-gated test can fail under load in
  the local full suite.
- The process can stay visible for 6–10 s after "drain complete" (seen in
  the acceptance dry run), well inside the 30 s stop grace.
- `main` is not branch-protected: the merge gate (green CI and an
  independent review) is enforced by the maintainers (`docs/runbook.md`,
  "Merge gate").

### Version string

`package.json` (root and the four workspaces), `/healthz`, Settings →
About, the boot log and the OpenAPI `info.version` read **1.0.0**. The image's
`org.opencontainers.image.version` label comes from the tag
(`FMD_WEB_VERSION`); `v1.0.0-rc1` is labelled `1.0.0-rc1` while
`/healthz` reads `1.0.0`, and only the final tag moves `:v1.0` and
`:latest`. The README and compose image pins move to `v1.0.0` after the
tag is published.

---

## 0.7.0 — 2026-12-30

**Released:** 2026-12-30 · **Tag:** `v0.7.0` (annotated, created after
the pre-tag audit) · **Commits:** `v0.6.0..` → main `08d8106` (the v0.7
merge train: PR #23 story 28, #28 story 46, #29 story 45, #30 story 31,
#31 story 30, #32 story 48, #33 story 47, #34 story 49, #35 story 52,
#36 story 50, #37 story 54, #38 story 53, #39 story 55, #40 story 56,
#41 story 57, #42 story 59) → the tagged commit `528c1fd` (PR #44
release prep story 58, #46 story 62, #48 story 64, #50 story 66)

The "honest UI & API" release. Four dry runs (desktop, mobile and
accessibility, API, operator) used 0.6.0 the way people do, and this
release fixes what they found. The UI and API now say what really
happened: a failed check, a dead proxy and a stalled download each show
up as themselves. A search walk serves every row once and ends. The
secrets you save in Settings are no longer plaintext in `app.db`. XPath
compares strings like FMD2 does, so several sites list their chapters
and pages again. The three open formal findings from 0.6.0 are fixed.
Per-fix detail is in `CHANGELOG.md` `[0.7.0]`.

### Highlights

- **Secrets sealed at rest.** Proxy passwords, per-site cookie strings
  and the webhook signing secret are sealed with AES-256-GCM under
  `FMD_WEB_SECRET`, or under a generated `<dataDir>/secret.key`. The
  first boot seals existing values and scrubs the plaintext from
  `app.db` and its WAL.
- **Truthful failures.** A favorite whose check fails says when and why
  and offers *Retry check*; Attention lists it. A dead global proxy reads
  "proxy unreachable" instead of marking every site down, and webhook
  deliveries that fail on it are held in `app.db` and redelivered when it
  answers. Error panels show the real cause, and download failures name
  the failing step.
- **No lost alerts.** An open `job.failed` window is stored in `app.db`,
  so a restart or upgrade inside the 15 minutes no longer loses the
  alert.
- **Search that ends.** Following `nextCursor` on `GET /api/search`
  serves every row exactly once and stops, in one relevance order over
  the whole walk, and page 2,000 costs about what page 1 does.
- **FMD2 parity in the engine.** XPath uses InternetTools' default
  collation (case-insensitive, numbers compared as numbers), attribute
  names match in any case, attributes come back in source order, and
  `not(@x)` / `string(@x)` / `json(@x)` work. WebToons, Manga18Club,
  MangaGo, Pururin and MangaPlusCreators list their pages or chapters
  again. Module options show their captions, and FMD2's one-argument
  `MangaInfoStatusIfPos` status keywords apply.
- **Formal fixes.** A 0.4.x upgrade seed no longer hides or floods new
  chapters (F18). A hung download is aborted by a lane watchdog
  (JobLifecycle F6). One anti-bot solve runs per site and host across both
  engine threads (EngineState F6).
- **Favorites.** *Transfer site* no longer floods the inbox with the new
  site's backlog and keeps "downloaded" marks. `unseenCount` matches the
  badge.
- **Mobile and accessibility.** No sideways scroll at 360 px, WCAG AA
  contrast in both themes, one `h1` per page, a skip link, reduced
  motion, one-tap rows, the content first on a phone, one Settings
  section at a time.
- **Desktop polish.** The Inbox groups arrivals by series, adult sites
  come last everywhere, *Transfer site* has a searchable target list, and
  every action confirms itself.
- **Docs and CI.** Real screenshots, an env-var table checked against
  the code, an `npm audit` gate on production dependencies, and a
  patched HTML parser chain.

### Upgrading from 0.6.0

**Take a cold copy of the data dir first.** Stop 0.6.0, wait for it to
exit, then copy the whole dir (`cp -a`, the `-wal` file included). That
copy is your rollback: **0.6.0 cannot use a data dir that 0.7.0 has
sealed** (see 1).

**Security: if you use the Authentik recipe, update your Caddyfile
(story 64).** The Authentik snippet shipped with 0.5.0 and 0.6.0 (and
its copy in `docs/REVERSE-PROXY.md`) has `trusted_proxies
private_ranges` in `forward_auth`. Caddy then passes a LAN client's own
`X-Forwarded-Host` to the outpost, which picks the application by it: a
client that names another Authentik application it can pass gets into
fmd-web without signing in.
- **Bundled compose** (`FMD_AUTH=authentik`): pull 0.7.0's
  `docker/caddy-auth/` and `docker compose up -d proxy`. If you copied a
  snippet elsewhere, copy it again.
- **Your own Caddy**: delete `trusted_proxies private_ranges` and add the
  `header_up X-Forwarded-Host {hostport}` / `-Proto {scheme}` / `-For
  {remote_host}` / `X-Original-URL` / `X-Original-Method` lines of
  `docs/REVERSE-PROXY.md` §Authentik (Authelia and oauth2-proxy get the
  same lines; they had no `trusted_proxies`, but a global one opens the
  same hole). Behind a CDN or another proxy, trust that edge's exact
  address only ("Forwarded headers and the auth server").
- **Traefik**: set `trustForwardHeader: false` on the `forwardAuth`
  middleware. **nginx**: overwrite `X-Forwarded-Host`/`-Proto`/`-Uri`/
  `-For` and `X-Original-URL` in the auth location (`auth_request`
  passes the client's on), built from `$host`, never `$http_host` (an
  absolute-form request line with a spoofed `Host` gets through
  `$http_host`).
- Check: `curl -H 'X-Forwarded-Host: <another app's host>'
  https://fmd.example.com/api/settings` must redirect to sign-in.

**1. Settings secrets are sealed at rest (PR #34, story 49).**
- At the first 0.7.0 boot every stored proxy password (global and per
  site), per-site cookie string and the webhook signing secret is sealed
  in place (`enc1.…` values in `app_settings`), and the old plaintext
  bytes are scrubbed from `app.db` and its WAL (one extra boot step on a
  large db). Nothing to do in the UI: the values keep working and stay
  write-only.
- The key: `FMD_WEB_SECRET` when it is set (it already sealed module
  accounts). Otherwise a random key in `<dataDir>/secret.key` (mode 0600,
  created the first time a secret is saved or sealed). **Back up
  `secret.key` together with `app.db`** — the runbook's data-dir table
  and live-backup loop now list it. Setting `FMD_WEB_SECRET` later
  re-seals the `secret.key` values under it at the next boot; keep the
  file until then.
- A value the current key cannot open (a changed `FMD_WEB_SECRET`, a
  restore without `secret.key`) does not stop the app: the boot logs
  `settings_secret_unreadable`, Settings shows the secret as stored but
  unreadable (`passState` / `secretState`: `sealed-unreadable`), saves
  keep the sealed value, and putting the key back brings it back. A new
  value or an explicit clear replaces it.
- **Backups taken before the upgrade still hold the plaintext.** Delete
  or re-encrypt them, or rotate the proxy password and webhook secret
  (`docs/runbook.md`, "What is in the data dir").
- **Rollback**: 0.6.0 reads the sealed `enc1.…` text as the password
  itself, so a proxy that needs a password fails and webhook signatures
  stop matching. Roll back with the cold copy, not the upgraded dir.

**2. Favorites: `unseenCount` (PR #34, story 49).** `GET /api/favorites`
gains `unseenCount` (the favorite's unseen Inbox arrivals, cleared by
Seen and Caught up), and the Favorites badge counts it. `newChapterCount`
is unchanged: the chapters the last check found. A script that showed
`newChapterCount` as "unread" should switch to `unseenCount`. Also
additive: `lastCheckFailure` on a favorite and `checkFailures` on
`GET /api/triage` (PR #38, story 53).

**3. Persisted alerts: `job.failed` windows and the held-webhook queue
(PR #36, story 50; PR #38, story 53).**
- An open `job.failed` window is stored in `app_settings`
  (`headless.jobFailedWindows`). After a restart it is re-armed for the
  rest of its 15 minutes, or sent at once if it closed while the app was
  down, at most once (a crash during that send loses it, never repeats
  it).
- Webhook deliveries that fail **on the global proxy** are held in
  `app_settings` (`webhook.parked`): at most 100 events, each kept 24 h,
  redelivered at most once when the proxy answers, also after a restart.
  A receiver that answers with an error, or is itself down, is handled
  as before: 3 attempts, then dropped with a log line.
- Both rows are part of `app.db`: a restored copy sends its pending
  alerts to the webhook configured in that copy.

**4. Search cursors (PR #39, story 55; PR #40, story 56).** The union
search `GET /api/search` now hands out a short, fixed-size cursor
(`w1.…`) for a position the server keeps for 30 minutes.
- If that position is gone (expired, server restarted) or a site's
  catalog was re-installed since the walk started, the next page answers
  **`409`** with `details.reason: "restart_search"` (`details.cause`:
  `cursor_expired` or `catalog_changed`). Run the search again from its
  first page. Browse does this by itself.
- **A cursor saved from 0.6.0 is a typed `400`**: start the search again.
- Each page now resumes right after the last row served (keyset paging,
  PR #42, story 59), so a long walk no longer slows down page by page.
  The first search after the upgrade rebuilds the per-site search index
  with a new index for filter-only searches, as every start does; a
  site search cursor (`GET /api/catalog/:id/search`) issued before the
  upgrade still resumes where it stopped.
- The walk has one relevance order across all pages, so concatenated
  pages may come back in a different order than 0.6.0 gave. Scripts that
  follow `nextCursor` until it is absent keep working; the loop in
  `docs/API.md` shows the 409 restart.

**5. XPath collation and attribute order (PR #33, story 47; PR #29,
story 45). Module results may change.** fmd-web now evaluates module
XPath as FMD2's InternetTools does: string comparisons and `contains`,
`starts-with`, `distinct-values`, `sort` and the like are
case-insensitive with numbers compared as numbers (`"05" = 5` is true,
node text is trimmed); element and attribute name tests match any case;
`@*` and unions such as `(@data-src|@src)` return attributes in source
order; `css("…")` matches case-insensitively. This is the FMD2 behaviour
(the corpus gate stays at 915/915 against the FPC oracle), but a site
can now return more chapters, pages or a different first match than on
0.6.0, for example a different image when a page has both `data-src`
and `src`. If a download that worked on 0.6.0 now differs, report it
with the module name.

**6. AVIF pages (PR #35, story 52).** A page whose bytes are AVIF (an
`ftyp` box with brand `avif` or `avis`) is saved as `.avif` again, as
0.5.x did. This is a deliberate extension beyond FMD2, which has no AVIF
handler (`docs/COMPAT.md`); FMD2's six formats are still checked first.
ZIP/CBZ keep the AVIF pages and EPUB lists them as `image/avif`. **PDF
refuses them** like WebP and GIF: pick CBZ or ZIP for sites that serve
AVIF, or re-encode. Your reader must support AVIF to show them.

**7. `npm audit` gate (PR #36, story 50), for contributors and forks.**
`scripts/ci.sh` and PR CI run `npm audit --omit=dev
--audit-level=high`. It needs registry access, and a newly published
high or critical advisory in a production dependency fails CI with no
code change; fix it with an upgrade or a root `overrides` pin, as the
HTML parser chain (`htmlparser2` 12, `domutils` 4.1.2) is pinned now.
Dev-only advisories are out of the gate.

**8. Smaller changes you may notice.**
- A download run with no progress for 10 minutes is aborted and retried,
  then fails as `worker_stalled` once its attempts are spent
  (`FMD_DOWNLOAD_STALL_TIMEOUT_MS`, default 10 min). Before, it held
  `running` and its lane slot until a restart.
- A favorite carried over from 0.4.x whose upgrade seed is still pending
  is merged as a set of chapters (new column `known_seed_checks`, added
  automatically) and clears at its 0.4.x count or after three checks.
- *Transfer site* stores the new site's current chapters as known: the
  next check reports 0 new. "Downloaded" marks follow by chapter link or
  title.
- A chapter enqueued with an absolute link is stored host-relative, as
  `/api/info` lists it, so it is the same chapter as its relative form
  (no second download). Jobs created without `mangaTitle` /
  `chapterName` take them from the site's info.
- A 502 `upstream_error` carries `details.cause` and, when the site
  answered, the real `details.httpStatus`; DNS, connect and proxy
  failures no longer claim "HTTP 500".
- The FMD2 import reports a ticked site login as skipped when
  `FMD_WEB_SECRET` is unset (it failed the whole apply with a 500
  before), reports persistent cookies as skipped, and lists the
  `modules.json` fields it does not import.
- A deleted or retention-pruned job's `staging/work/` dir is removed as
  soon as no job row can resume from it, not at the next restart.
- The OpenAPI document gains a `webhooks` section and `x-websocket` frame
  schemas, and declares library files and covers as binary. Regenerate
  generated clients if they choke on the new keys.
- Inbox order: same-time arrivals are ordered by arrival, not by chapter
  link (existing rows keep their order).
- On a phone, Browse and Downloads fold their options behind one toggle,
  and Settings shows one section at a time.

### What changed

- **Favorites checks** — scheduled checks no longer stop silently, as they
  could in 0.6.0 when a wake timer fired 1 ms early (story 66).
- **Truthful failures** — check failures shown and retried, proxy
  failures blamed on the proxy, plain error panels, the failing hop in
  download errors (story 53); durable `job.failed` (story 50).
- **Security** — settings secrets sealed at rest (story 49); patched
  HTML parser chain and the `npm audit` gate (story 50); bracketed IPv6
  hosts checked by the outbound policy (story 46).
- **API** — terminating search walk with one order and keyset paging
  (stories 55, 56, 59);
  `unseenCount`, `lastCheckFailure`, `checkFailures`; host-relative
  chapter links; OpenAPI webhooks and `/ws` schemas (stories 49, 53,
  55).
- **Engine parity** — XPath collation, attribute-name case and order,
  attribute arguments, `css()` (stories 45, 47); option captions, AVIF
  as an extension (story 52); status keywords (story 53).
- **Formal** — F18 seed, lane watchdog (JobLifecycle F6), single-flight
  solve (EngineState F6) (story 48); phase-2 re-verification (story 31).
- **UI** — desktop polish and P1s (stories 53, 54), mobile and
  accessibility (stories 28, 56); the "missing" and "orphan" file-state
  badges meet the 4.5:1 contrast floor in the light theme (story 62).
- **Operations and docs** — real screenshots, env table checked against
  the code, runbook headless alerting (story 30); staging dirs bounded,
  FMD2 import checked against a real FMD2 export (story 57); P3 sweep
  (story 46).

### Known issues

Checked on main `08d8106` (a process twin built from it, a fresh data
dir, live sites from this network, plus code reads and probes; the
release-prep evidence lists how). Fixed since 0.6.0 and removed from
this list: plaintext settings secrets (story 49), AVIF pages not saved
(story 52), the first-run module validation not yielding (story 46), a
`job.failed` window dropped at shutdown (story 50), JobLifecycle F6 and
EngineState F6 (story 48), a deleted download's `staging/work/` dir
kept until a restart (story 57), and "modules do not receive saved
option values", which story 44 had already fixed in 0.6.0 (the stored
value reaches `GetOption` through every engine service).

- **Starter sites: MangaKakalot and MangaNato chapter pages are
  challenged; MangaKatana needs Server 2 (medium).**
  - **MangaKatana** works on Server 2, the fresh-install default: a
    61-page chapter downloaded to a `.cbz` in the release check. Server
    1 answers 403 to image requests. **A data dir upgraded from 0.5.x
    keeps Server 1**: switch it under Settings → Sites → MangaKatana →
    **Configure** → *Server preference*.
  - **MangaKakalot** and **MangaNato**: search, catalog and chapter
    lists work, but their chapter pages answered a Cloudflare challenge
    from the check's network, so the downloads failed with the
    `antibot` cause (`GetPageNumber failed: HTTP 403`, the "Anti-bot"
    group in Attention). Their info pages come back without a title
    (`N/A`); the manga page and a follow by URL use the catalog title
    instead. A residential connection may not be challenged; otherwise
    use another site.
  - The starters are installed on a fresh data dir's first run only: an
    upgraded data dir keeps its installed catalogs as they are.
  - A changed module option applies to the next module request; a manga
    page fetched in the last minute is served from the 60 s info cache
    and does not reflect it yet.
- **An interrupted 0.5.0 first run is adopted as bootstrapped (low,
  0.5.x upgrades only).** A 0.5.0 data dir whose very first bootstrap
  stopped part-way is recorded as bootstrapped by its first 0.6+ boot,
  and the missing starter catalogs are not installed. Install them from
  Settings → Sites (**Install catalog**).
- **The app cannot be embedded in an iframe (by design, since 0.5.0).**
  Every response carries `X-Frame-Options: DENY` and
  `Content-Security-Policy: frame-ancestors 'none'`, so dashboard iframe
  tiles (Homarr, Organizr, Heimdall, Home Assistant `panel_iframe`) show
  a blank panel. Use a link tile.
- **MangaPill covers do not load.** MangaPill serves covers from
  `cdn.readdetectiveconan.com`, another domain than the module's, and
  `/api/cover` answers `400 cover url host … is not permitted for module
  …`. The preview and manga page show "No cover". Downloads are not
  affected.
- **`[::1]` with an empty allow-list (low).** Bracketed IPv6 URLs now
  keep their brackets and reach the outbound policy (story 46). With an
  empty `FMD_HTTP_ALLOW_HOSTS`, the `[::1]` literal is still refused
  while `127.0.0.1` and `localhost` are allowed; list it to use it. No
  module in the pinned FMD2 tree uses an IPv6 literal URL.
- **No Public Suffix List.** The registrable-domain check behind
  redirect credential scoping and the cover proxy uses the last two
  labels, or three under a short list of multi-part suffixes (`co.uk`,
  `com.cn`, …). Private suffixes such as `github.io` or `blogspot.com`
  collapse to one site, so a redirect from `alice.github.io` to
  `bob.github.io` keeps the module's cookies (`docs/COMPAT.md`).
- **x64 V8 crash (nodejs/node#67556, open upstream, mitigated).** The
  server runs with `--wasm-wrapper-tiering-budget=2147483647` (logged at
  boot). If a process still dies with `Check failed:
  jit_page.has_value()` or `Mutex corrupt`, let the container restart
  and report it (`docs/runbook.md`).
- **Known-broken modules: the same set as 0.1.0.** 83 of 454 modules
  carry a known-broken flag (`madara.run_html_load` 76,
  `webdriver.bypass` 4, `fmd.subprocess` 3), shown in-app. 5 Lua files
  fail to register (JapScan, MangaPlus, Shakai, acqqcom, dm5); the
  first-run log names them.
- **XPath differences left (story 47).** `node-name()`, and `name()`
  over JSON values, still differ from FMD2.
- **Upgrade-seed residuals (story 48, low).** A 0.4.x favorite whose
  series had no chapters at the upgrade keeps its seed marker until a
  check sees a non-empty list, and that check marks those first chapters
  as known (not announced, not auto-downloaded). If the first listing
  after the upgrade drops an old chapter while a new one appeared, the
  dropped chapter is reported once when it comes back. A truncated first
  listing while chapters are being published can seed up to the
  shortfall of those chapters within the three seed checks. Download
  such chapters from the series page.
- **Old backups hold plaintext secrets (story 49).** See upgrade note 1.
  A lost `secret.key` (or a changed `FMD_WEB_SECRET`) leaves the sealed
  settings secrets unreadable until the key is back.
- **Webhook delivery is still lossy outside proxy outages.** Only
  deliveries that fail on the global proxy are held (100 events, 24 h
  each, oldest dropped first). A delivery whose receiver fails is
  dropped after 3 attempts, and a crash during a held redelivery can
  lose that one event. A `failure.digest` window still open at shutdown
  is dropped without being sent (unlike `job.failed`, it is not
  persisted). The inbox, Attention and `GET /api/jobs?state=failed`
  stay the source of truth.
- **A connection wait holds an engine thread.** With a low
  `MaxConnectionLimit`, a module request waiting for a free connection
  holds the engine thread it runs on, so other sites' info and search
  requests can wait behind it.
- **Anti-bot clearance is not kept across a restart** (TLA+ EngineState
  F8). Only account login cookies are restored, so the first request to
  a challenged site after a restart solves again.
- **Check-missing is not single-flighted** (TLA+ FavoritesPipe F14,
  benign): a manual missing-chapter check can fetch alongside a scheduled
  check of the same favorite.
- The SSO snippets in `docker/caddy-auth/` are untested against a live
  identity provider. The forwarded-header fix (story 64, upgrade note
  "Security") is proven with Caddy 2.11.9 against a stub outpost that,
  like Authentik's, picks the application by `X-Forwarded-Host`; the
  nginx recipes (Debian's nginx) run against the same stub in CI; the
  Traefik ones were run by hand only.
- The release workflow does not run the compose stack itself: the
  `docker` job (image build and compose e2e through Caddy) runs on every
  PR and main push in `ci.yml`, and the release `image` job builds the
  tagged image.

### Version string

`package.json` (root and the four workspaces), `/healthz`, the boot log
and the OpenAPI `info.version` read **0.7.0**. The image's
`org.opencontainers.image.version` label comes from the tag
(`FMD_WEB_VERSION`); a release candidate `v0.7.0-rcN` is labelled
`0.7.0-rcN` while `/healthz` reads `0.7.0`. The README and compose image
pins move to `v0.7.0` after the tag is published.

---

## 0.6.0 — 2026-12-29

**Released:** 2026-12-29 · **Tag:** `v0.6.0` (annotated, created after
the pre-tag audit) · **Commits:** `v0.5.0..` → main `aef737b` (the v0.6
merge train: PR #10 story 25, #5 story 22, #7 story 23, #8 story 24,
#21 story 40, #11 story 27, #20 story 39, #14 story 29, #15 story 36,
#13 story 35, #16 story 31, #22 story 41, #18 story 38) → the release-prep
commit (story 42)

The "set and forget" release. 0.5.0 made the pipe correct when nobody
was watching; 0.6.0 makes it last and tell you when it does not. The data
dir can be copied to a new path and keeps working (a real backup and
restore). New chapters and failed downloads reach you by webhook without
opening the UI. Every outbound connection now goes through the proxy and
the allow-list: module and catalog sync, the FlareSolverr sidecar and
webhook deliveries included, and DNS answers that point at a private
address are refused. A shutdown fits Docker's stop grace, and a V8 crash
that could restart a busy x64 server mid-download is mitigated. Two
stories planned for 0.7 also shipped here: API correctness (story 27)
and workflow polish (story 29). Per-fix detail is in `CHANGELOG.md`
`[0.6.0]`.

### Highlights

- **Portable data dir.** Library rows store paths relative to
  `<dataDir>/library`, so a cold copy booted at another path serves every
  file, rescans clean and keeps new chapters in the existing series
  folder.
- **Headless observability.** Two new webhook events, `chapter.new` and
  `job.failed` (grouped per site in a 15-minute window), with a switch
  each in Settings → Webhook. Every terminal download failure writes one
  structured `job_failed` log line with its typed cause.
- **Outbound hardening II.** DNS-resolved private addresses are refused
  under `FMD_HTTP_ALLOW_HOSTS=*`, private IP literals in every spelling
  too. Module and catalog sync, FlareSolverr and webhooks use the global
  proxy and fail closed. FlareSolverr's port is no longer published. A
  module request redirected to another site drops its cookies and
  credentials.
- **Engine fidelity.** A module's `MaxConnectionLimit` is honored like
  FMD2 does, failed jobs carry a typed `failureCause`, an anti-bot page
  marks a site `blocked` instead of `unreachable`, and cancelling a
  chapter reaches the engine worker.
- **Favorites.** No re-download after a crash between finalize and
  `done` (F9), the digest is sent even when a sweep outlasts the check
  interval (F13), and a truncated first check after a 0.4.x upgrade no
  longer floods the inbox (F17).
- **API correctness.** The app serves its OpenAPI document at
  `GET /api/openapi.json`; ids, pagination, client errors and sync results
  are truthful (details below).
- **Workflow polish.** One vocabulary (Follow, Download, Adult), an
  actionable Inbox and Attention, an honest first run, SFW starter
  catalogs, MangaKatana chapters list their pages again, and module
  options (such as MangaKatana's server) take effect.
- **Operability.** `stop_grace_period: 30s` in compose, a SIGTERM drain
  that closes connections before it flushes, a boot sweep that no longer
  blocks `/healthz`, and PR CI that builds the image and runs the compose
  stack.

### Upgrading from 0.5.0

**Take a cold copy of the data dir first. The 0.6.0 upgrade is one-way.**
Stop 0.5.0, wait for it to exit, then copy the whole dir (`cp -a`, the
`-wal` file included). That copy is your rollback.

**1. Data-dir portability migration (PR #5, story 22).** The first 0.6.0
boot converts the absolute library paths 0.5.0 recorded into paths
relative to `<dataDir>/library`, in one transaction. Nothing on disk is
moved or renamed. **0.5.0 cannot read a converted data dir**: booted on
one, it answers 404 for every library file and its rescan reports every
file as an orphan. To roll back, stop 0.6.0 and put the cold copy back at
the path 0.5.0 ran at.
- A row under the current library root always converts. A row from a
  previous location converts only when the disk proves the move for that
  row (the recorded path is gone, and a file with the same size and mtime
  sits at the same place under the new root). Everything else keeps its
  absolute path and shows up in the rescan as `outsideRoot`; deletes
  never follow such a row.
- The boot log line `library_path_migration` reports `converted=…`,
  `unconfirmed=…` and, after a move, `relocatedFrom=…`.
- Restoring a copy on the **same host at a new path**: move the original
  data dir away before the copy's first boot, or its rows keep pointing
  at the original.
- Procedure, recovery and what is and is not in the data dir:
  `docs/runbook.md`, "Upgrading a v0.5 data dir — ONE-WAY" and
  "Restore".

**2. Stop grace: 30 s (PR #18, story 38).** The SIGTERM drain is bounded
at 25 s, and Docker's default stop timeout is 10 s, so a long drain was
SIGKILLed. `docker/compose.yml` now sets `stop_grace_period: 30s` on
`app`. If you run your own compose file, add the same line. With plain
`docker run`, pass `--stop-timeout 30` (README quickstart). Kubernetes:
set `terminationGracePeriodSeconds` to at least 30.

**3. Process mode: `web/dist-web` is no longer committed (PR #13, story
35).** The SPA bundle is a build output now. The image, compose and
`scripts/e2e.sh` build it themselves. If you run the process twin from a
checkout, run both builds after every pull:
`npm run build && npm run build -w @fmd/web`. Without the second one the
boot log warns `WARNING: no SPA bundle at …` and only the API works.

**4. V8 flag (PR #21, story 40).** The server now sets
`--wasm-wrapper-tiering-budget=2147483647` itself at startup and logs
`fmd: v8: wasm-wrapper-tiering-budget=2147483647 (nodejs/node#67556
mitigation)`. Nothing to configure. Do not try to pass it through
`NODE_OPTIONS`: Node rejects it there (exit 9). Cost: about 10% on wasm↔JS
calls only; pure Lua is unaffected. A custom launcher that does not run
`server/dist/src/runtime-entry.js` does not get the flag
(`docs/runbook.md`, "V8 wasm flag — production setting").

**5. API changes for scripts (PR #11, story 27; PR #10, story 25).**
Response bodies and 200 shapes are unchanged. These changed:
- Path ids follow what each route parses: job and library ids are
  decimal strings, a favorite id is any non-empty
  `LowerCase(ModuleID+Link)`. The spec used to claim 32-hex for every
  `{id}`. Regenerate any client built from the old spec. The app now
  serves its spec at `GET /api/openapi.json`.
- Pagination runs to the end. `GET /api/library` returns `nextCursor` on
  every page but the last (it stopped after 50 files before), and the
  `filter=missing` cursor no longer skips a row. `GET
  /api/catalog/:id/latest` and `/title` accept the `?cursor=` they hand
  out (it wins over `page`). `GET /api/inbox` pages with `limit` +
  `cursor` (no `limit` = the whole view, as before). Every listing leaves
  `nextCursor` **out** on its last page instead of sending `null`: test
  for a missing field.
- Client errors are 400, not 500: malformed JSON, an empty JSON body, an
  unsupported `Content-Type` or a JSON body over 1 MiB is
  `400 bad_request` with `details.reason` set to the parser's `FST_*`
  code. The API never answers 413.
- A failed sync is no longer `200 {"ok":true}`. `POST
  /api/sync/catalog/:id` answers `404 not_found` (`details.reason:
  "no_catalog"`) when FMD2-DB has no catalog for the site and `502
  upstream_error` for any other failure (outcome in `details.result`).
  `POST /api/sync/catalog/all` answers 502 when any catalog failed (every
  outcome in `details.results`). A module sync whose fetch throws is 502
  (was 500).
- Jobs gain `failureCause` (`module_error`, `network`, `antibot`,
  `engine`, `storage`, `policy`), and `availability.status` gains
  `blocked`. Both are additive, but a client that switches exhaustively
  on `availability.status` must handle the new value (docs/API.md,
  "Additive enum values").

**6. Webhook: new events and fields (PR #7, story 23; PR #22, story 41;
PR #18, story 38).**
- **A configured webhook starts receiving `chapter.new` and `job.failed`
  right after the upgrade**: a stored config without these toggles reads
  them as on. To turn them off, untick "New chapters found by a check"
  and/or "Download failures, grouped per site" in Settings → Webhook, or
  send `PUT /api/settings/webhook` with `"events": {"chapterNew": false,
  "jobFailed": false, …}`. Both events are also published on `/ws` as
  `notice` frames. Payloads and a signature-verification snippet:
  `docs/API.md`.
- `job.failed` samples carry `failureCause`, and the window counts them
  in `failureCauses` (beside `failureKinds`). Rows without a recorded
  cause omit the field. Receivers should ignore keys they do not know.
- **Webhook deliveries now use the global proxy** and fail closed: a dead
  proxy fails the delivery (`proxy request failed via …`) and nothing
  goes direct. With a global proxy set, a LAN webhook receiver must now
  be reachable from that proxy. The module allow-list does not apply to
  the webhook URL.

**7. Outbound policy (PR #8, story 24).**
- Module and catalog sync now use the global proxy and fail closed. With
  a dead proxy, a module or catalog sync fails instead of going direct.
- Under `FMD_HTTP_ALLOW_HOSTS=*`, a hostname whose DNS answer is
  private (127.0.0.1, 10.x, 169.254.169.254, ::1, fc00::, CGNAT and the
  like; one private address refuses the whole name) is refused, for
  module requests, page images and covers. A site on your
  LAN must now be named exactly in the allow-list (host or CIDR). A name
  that only starts with `127.` (`127.0.0.1.nip.io`) is not loopback.
- Every URL handed to the FlareSolverr sidecar passes the same policy.
  There, `localhost` names and loopback answers are always refused, and
  single-label (compose service) names need an exact allow-list entry.
  Solves with proxy credentials are refused, because FlareSolverr cannot
  authenticate to a proxy.
- `docker/compose.yml` no longer publishes FlareSolverr's port 8191 on
  the host. The app reaches it on the compose network. If something
  outside compose used `host:8191`, that stops working (by design: it is
  an unauthenticated fetch-anything API).

**8. Smaller changes you may notice.**
- The UI says **Follow / Following / Unfollow** (was *Add to favorites*
  …), **Download** (was *Enqueue*) and **Adult** (was *H-Sites*). The
  page is still called Favorites.
- A fresh data dir's first-run starter catalogs are MangaKatana,
  MangaKakalot and MangaNato (no adult catalog by default). **An upgraded
  data dir gets none of them automatically**: the first 0.6.0 boot
  records it as bootstrapped (`bootstrap-state.json`), keeps its installed
  catalogs as they are, downloads nothing from FMD2-DB and is ready
  without it. To add the new starters, open Settings → Sites and click
  **Install catalog** on each. Changing `FMD_BOOTSTRAP_CATALOGS` later
  never installs anything on an existing data dir either. On a restart
  the banner reads "Starting up" and `/readyz` says `startup: …`; only a
  fresh data dir's first bootstrap says "First-run bootstrap running".
- A module that declares `MaxConnectionLimit` (17 FMD2 modules declare one)
  now never has more requests open than that, page images included, so
  those sites download more slowly, as they do in FMD2.
- A favorite's **N new** badge counts its unseen Inbox arrivals, so it
  can drop after the upgrade (it used to keep showing e.g. "1219 new").

### What changed

- **Durability** — portable data dir with a one-way migration (story 22);
  no re-download after a crash (F9) and no partial-seed flood after a
  0.4.x upgrade (F17) (story 39).
- **Observability** — `chapter.new` and `job.failed` webhooks and `/ws`
  notices, `job_failed` log lines, typed failure causes on jobs and
  webhooks, the favorites digest no longer starves (stories 23, 25, 39,
  41).
- **Outbound** — DNS-resolved private addresses refused; sync,
  FlareSolverr and webhooks through the proxy and the policy; module
  redirects keep credentials on-site; refusals filed as `policy`
  (stories 24, 35, 38, 41).
- **Engine** — `MaxConnectionLimit`, `blocked` availability, chapter
  cancel and per-op deadlines (story 25); liberal `json()` like FMD2, so
  MangaKatana lists its pages (story 36); V8 wasm crash mitigation (story
  40); module options split their items like FMD2 and the stored value
  reaches the module (story 44).
- **API** — served OpenAPI, truthful ids, pagination to the end, 4xx for
  client errors, truthful sync status (story 27).
- **UI** — one vocabulary, Attention badge, Inbox Download action,
  honest first-run search, SFW starters, no "No entries" flash during a
  re-run (stories 29, 38).
- **Operations** — 30 s stop grace, drain closes connections first, the
  boot sweep yields, the restart log no longer says "first-run", docs
  quote Caddy's real `FMD_AUTH` errors, release images can never be
  labelled `local` (story 38).
- **CI** — PR CI builds the image and runs the compose stack through
  Caddy (story 35); `web/dist-web` is a build output.
- **TLA+** — FavoritesPipe and SyncInstall re-verified on the 0.5.0 code
  (story 31); TLC run scripts guard the disk.

### Known issues

Checked live on 2026-12-29 on the story-44 code (one search, one manga
page, one chapter page list and one image per starter site):

- **Starter sites: MangaKatana needs Server 2; MangaKakalot and MangaNato
  may be challenged (medium).**
  - **MangaKatana**: its default image server ("Server 1") refuses image
    requests with 403 (an nginx Referer check; FMD2 sends no Referer
    either). **A fresh 0.6.0 install defaults MangaKatana to Server 2**
    (seeded once as a normal user setting on the first run; you can
    change it under Settings → Sites → MangaKatana → **Configure** →
    *Server preference*). Checked live on a fresh data dir: a 50-page
    chapter downloaded to a `.cbz` (50 JPEG pages + ComicInfo.xml). **A
    data dir upgraded from 0.5.x keeps Server 1** (upgrades are never
    changed): switch it to **Server 2** there by hand. Before 0.6.0 this
    setting offered one entry and had no effect.
  - **MangaKakalot** and **MangaNato**: search and chapter lists work,
    but their chapter pages answered a Cloudflare challenge from the
    check's network, so downloads are unverified and may fail with the
    `antibot` cause (the "Anti-bot" group in Attention). Their manga
    pages also come back without a title (the title comes from the
    challenged page; chapters are listed). A residential connection may
    not be challenged; otherwise use another site.
  - The starters are installed on a fresh data dir's first run only
    (story 43): a data dir that already bootstrapped never gets a changed
    starter list, and its installed catalogs stay as they are.
  - A changed module option applies to the next module request; a manga
    page fetched in the last minute is served from the 60 s info cache
    and does not reflect it yet.

- **AVIF pages are not saved (low, FMD2 parity).** Saved pages are now
  named by their bytes like FMD2 (JPEG, PNG, WebP, GIF, BMP, TIFF), which
  fixed MangaKatana's Server 2 (JPEGs served as
  `application/octet-stream`). A page whose bytes are AVIF matches none
  of these and fails with "not an image", as it does in FMD2; 0.5.x saved
  it from an `image/avif` Content-Type.

The items below were re-checked on `aef737b` (code read or live check on
a process twin; the evidence lists how).

- **An interrupted 0.5.0 first run is adopted as bootstrapped (low).**
  If a 0.5.0 data dir's very first bootstrap stopped part-way (some
  starter catalogs not yet installed) and the dir is then upgraded, 0.6.0
  cannot tell it from a finished one (0.5.0 wrote no first-run marker): it
  records it as bootstrapped and does not install the missing catalogs.
  Install them from Settings → Sites (**Install catalog**). A data dir
  whose first run happens on 0.6.0 retries until every starter is in.
- **The app cannot be embedded in an iframe (by design, since 0.5.0).**
  Every response carries `X-Frame-Options: DENY` and
  `Content-Security-Policy: frame-ancestors 'none'`, so dashboard iframe
  tiles (Homarr, Organizr, Heimdall, Home Assistant `panel_iframe`) show
  a blank panel. No setting relaxes this; use a link tile. Stripping the
  headers at your proxy is not supported.
- **Secrets are stored in the clear in `app.db`.** The API never returns
  them (write-only since 0.5.0), but the webhook signing secret and the
  global proxy password sit as plain JSON in the `app_settings` table
  (`webhook.config`, `proxy.global`). Protect the data dir and its
  backups like a credentials file.
- **MangaPill covers do not load.** MangaPill serves covers from
  `cdn.readdetectiveconan.com`, another domain than the module's, and
  `/api/cover` only fetches covers from the module's own site or a short
  built-in list of image CDNs (400 `cover url host … is not permitted for module …`). The preview and manga page
  show "No cover". Downloads are not affected.
- **Bracketed IPv6 URLs in module requests fail.** The request-URL
  massaging percent-encodes the brackets (`http://[::1]/` becomes
  `http://%5B::1%5D/`), and the transport then rejects it as a bad URL,
  so the request fails as `network`. Nothing is sent. With an empty
  allow-list, the `[::1]` literal is also refused although loopback is
  otherwise always allowed. No module in the pinned FMD2 Lua tree uses
  an IPv6 literal URL.
- **The first-run module validation does not yield.** On an empty data
  dir, the staged validation of a freshly synced module tree runs the
  454 modules in one go, so `/healthz` can stall for ~2.6–3.4 s during
  the first boot and a SIGTERM in that window waits for it. Restarts are
  not affected: the boot registry sweep yields since story 38. Well
  inside the 30 s stop grace.
- **No Public Suffix List.** The registrable-domain check behind
  redirect credential scoping and the cover proxy uses the last two
  labels, or three under a short list of multi-part suffixes (`co.uk`,
  `com.cn`, …). Private PSL suffixes such as `github.io` or
  `blogspot.com` collapse to one site, so a redirect from
  `alice.github.io` to `bob.github.io` keeps the module's cookies, and
  an unlisted public multi-part suffix behaves the same (`docs/COMPAT.md`).
- **x64 V8 crash (nodejs/node#67556, open upstream, mitigated).** Since
  story 40 the server and the test gate run with
  `--wasm-wrapper-tiering-budget=2147483647`, which took the crash from
  8 in 600 runs to 0 in 600. If a process still dies with `Check failed:
  jit_page.has_value()` or `Mutex corrupt`, re-run (CI) or let the
  container restart, and report it (`docs/runbook.md`).
- **Known-broken modules: the same set as 0.1.0.** 83 of 454 modules
  carry a known-broken flag (`madara.run_html_load` 76, `fmd.subprocess`
  3, `webdriver.bypass` 4), shown in-app (`known_broken_flags` on
  `/api/modules`, Settings badges). 5 of 417 Lua files fail to register
  (98.8%); the first-run log names them.
- Modules do not yet receive saved option values at run time: Lua's
  `GetOption` gets the declared default. The values are stored and shown.
- The SSO snippets in `docker/caddy-auth/` are untested against a live
  identity provider.
- Three TLA+ findings stay open (`tla/README.md`):
  - JobLifecycle F6: a hung download stays `running` until a restart.
    There is no watchdog by design, until claim-epoch fencing exists.
  - EngineState F6: the walk thread and the engine thread can run an
    anti-bot solve for the same site at the same time.
  - FavoritesPipe F14 (benign): a manual missing-chapter check is not
    single-flighted with a scheduled check of the same favorite.
- **A 0.4.x favorite whose series had no chapters at upgrade** keeps its
  one-time seed marker until a check sees a non-empty chapter list. That
  check marks those first real chapters as known: they are not announced
  in the inbox and not auto-downloaded. More generally, a chapter
  released while a seed is still pending is absorbed into the seed
  (story 39). Download those chapters from the series page.
- **`job.failed` at shutdown.** A `job.failed` window that is still open
  when the app stops is dropped without being sent (the same accepted
  loss as `failure.digest`). The failed jobs stay in Downloads and
  `GET /api/jobs?state=failed`, and each wrote its `job_failed` log line.
- **A connection wait holds an engine thread.** With a low
  `MaxConnectionLimit`, a module request waiting for a free connection
  holds the engine thread it runs on, so other sites' info and search
  requests can wait behind it.
- Deleting a running download leaves its work folder under
  `staging/work/` until the next restart, which removes it.
- The release workflow does not run the compose stack itself: the
  `docker` job (image build + compose e2e through Caddy) runs on every PR
  and main push in `ci.yml`, and the release `image` job builds the
  tagged image.

### Version string

`package.json` (root and the four workspaces), `/healthz`, the boot log
and the OpenAPI `info.version` read **0.6.0**. The image's
`org.opencontainers.image.version` label comes from the tag
(`FMD_WEB_VERSION`); a release candidate `v0.6.0-rcN` is labelled
`0.6.0-rcN` while `/healthz` reads `0.6.0`. The image job fails if
`FMD_WEB_VERSION` or `FMD_WEB_REVISION` is empty.

---

## 0.5.0 — 2026-12-28

**Released:** 2026-12-28 · **Tag:** `v0.5.0` (annotated, created after
the release audit) · **Commits:** `v0.4.4..` → `8991b66` (PR #1: the 17
v0.5 correctness fixes) → `f5920d6` (PR #2: pull-request CI) →
`795a582` (PR #6: e2e import race) → `8fe6a9a` (PR #3: required reverse
proxy) → `da6a18d` (PR #4: favorites correctness sweep) → the
release-prep commit → the release-audit fixes (story 34: upgraded
favorites, `FMD_AUTH` whitelist, base-image re-pin, these notes) (release
head)

The "safe and correct unattended" release. Six TLA+ models (now in
`tla/`) and a UX/API/operator review battery found the ways the pipe
went wrong when nobody was watching: duplicate or resurrected jobs, a
server crash on delete, lost cookies, live updates that reverted, a
favorite that treated its whole backlog as new, broken catalogs that
replaced good ones, two series in one folder. Each one is fixed, with a
regression test that fails on 0.4.4. The deployment is now safe by
construction: **a reverse proxy is required**, and the app refuses
connections it cannot trust. Per-fix detail is in `CHANGELOG.md`
`[0.5.0]`.

### Upgrading from 0.4.x

Back up the data volume first. 0.5.0 migrates in place (new `app.db`
keys, a journaled library-layout pass, a boot sweep of old staging
leftovers) and has no downgrade path.

**1. BREAKING — put the app behind a reverse proxy (PR #3, story 20).**
fmd-web has no login, and 0.4.x published port 3000 on every interface:
anyone on the LAN had full control, and any website you visited could
rotate the API token or set the global proxy with a cross-site request.
0.5.0 accepts connections only from loopback and `FMD_TRUSTED_PROXIES`,
checks the Host against `FMD_PUBLIC_ORIGIN` (DNS rebinding), and refuses
cross-site state-changing requests and WebSocket upgrades. Pick one
shape (details: [`docs/REVERSE-PROXY.md`](REVERSE-PROXY.md)):

- **Repo compose, this machine only (the new default).**
  `docker compose -f docker/compose.yml up -d` now starts a digest-pinned
  Caddy `proxy` in front of `app`. The app's port is no longer
  published, and the proxy listens on **`127.0.0.1:8080` only**: open
  <http://localhost:8080> instead of `:3000`. Bookmarks, uptime checks
  and scripts that used `host:3000` move to `localhost:8080`.
- **LAN or internet: an explicit overlay that requires SSO.** Add
  `-f docker/compose.public.yml` and set `FMD_SITE_ADDRESS` (a DNS name
  gets automatic TLS), `FMD_PUBLIC_ORIGIN` (the URL people type) and
  `FMD_AUTH` (`authelia`, `authentik` or `oauth2-proxy`, snippets in
  `docker/caddy-auth/`). The overlay refuses to start without all
  three, and `FMD_AUTH=none` answers 403. Any other `FMD_AUTH` value
  also fails closed, in one of two ways. A name with no snippet file (a
  typo such as `authlia`, the wrong case such as `Authelia`, a stray
  space) or a malformed pattern (`auth[e]lia`) stops Caddy from starting
  (`File to import not found`), so nothing listens. A glob or path that
  Caddy can import (`x*`, `*`, `none*`, `refuse`) starts the proxy, but
  every request gets 403 ("unsupported FMD_AUTH value"). It needs Docker Compose
  ≥ 2.24.4, because it uses `ports: !override`. Optional: `FMD_BIND_ADDRESS`, `FMD_HTTP_PORT`,
  `FMD_HTTPS_PORT`.
- **Behind your own proxy (Traefik, nginx, Caddy, k8s ingress).** Stop
  publishing the app port to the network, set
  `FMD_TRUSTED_PROXIES` to the proxy's address, CIDR or container name,
  and set `FMD_PUBLIC_ORIGIN` to your URL. A proxy on the Docker host
  in front of `-p 127.0.0.1:3000:3000` reaches the app from the bridge
  gateway (usually `172.17.0.1` for `docker run`), not from 127.0.0.1,
  so trust that address. If the app runs under compose, its project
  network has its own gateway (typically `172.18.0.1` or higher), so look
  it up with `docker network inspect <project>_default`; the repo compose names it `fmd-web_default`. A proxy
  container on the same compose network is trusted by its service or
  container name instead (`docs/REVERSE-PROXY.md` Option 2). **`FMD_PUBLIC_ORIGIN` is
  required whenever `FMD_TRUSTED_PROXIES` is set**: the app exits at boot
  (`FATAL: FMD_PUBLIC_ORIGIN is required …`, exit 2) without it. The
  proxy must pass the original `Host` (or overwrite `X-Forwarded-Host`)
  and support WebSocket upgrades on `/ws`; allow 100 MB uploads (FMD2
  import).
- **Plain `docker run`.** Use the two-container form in the README
  quickstart (app with no `-p`, Caddy on `127.0.0.1:8080`).

What a missed step looks like: `403 forbidden` (`untrusted_peer`, the
body names `FMD_TRUSTED_PROXIES`), `421 misdirected_request`
(`host_not_allowed`: fix `FMD_PUBLIC_ORIGIN`), or `403 cross_origin`
for a browser on another origin. `/healthz` and `/readyz` stay open to
any peer, so container and k8s probes keep working. `FMD_ALLOW_DIRECT=1`
admits any peer for throwaway tests only (WARNING banner at boot).

**The app can no longer be embedded in an iframe.** Every response now
carries `X-Frame-Options: DENY` and `Content-Security-Policy:
frame-ancestors 'none'`. That stops clickjacking of Settings actions
such as token regeneration and delete. Dashboard iframes therefore show
a blank panel: Homarr, Organizr and Heimdall iframe tiles, and Home
Assistant `panel_iframe` / webpage cards. No setting relaxes this. Use
a link tile that opens fmd-web in its own tab. Stripping the headers at
your proxy reopens the hole the change closes and is not supported.

**2. API scripts.** Scripts that send no `Origin` header (curl, the
*arr-style token clients) keep working through the proxy, with the same
token. These responses changed:

- Settings secrets are write-only. `GET /api/settings` and
  `/api/modules` return `proxy.passSet` / `webhook.secretSet` instead of
  the proxy password and webhook secret. On `PUT`, an omitted `pass` /
  `secret` keeps the stored value and `""` clears it. A proxy password
  is kept only while host and user are unchanged, a webhook secret only
  while the URL is unchanged. New error codes: `forbidden`,
  `misdirected_request`.
- Re-enqueueing a chapter that is already downloaded returns the live
  job, or `409 already_downloaded`; pass `redownload: true` to download
  it again. Batch download lists such chapters in a new `skipped` field.
  There is at most one live job per chapter.
- Job reads include `idempotencyKey`, and job rows (REST and WebSocket)
  carry an optional `siteName`. WebSocket frames gain `epoch` and
  `replay` (additive).
- Triage gains the causes `module_broken` and `engine_fault`; `other`
  covers fewer failures, so `POST /api/triage/retry {"cause":"other"}`
  retries fewer rows. Tolerate cause values you do not know.
- A save-to that is absolute or escapes the library root (`..`) is
  rejected with `400`. Save-to is always relative to the library root
  (`library/`); the UI placeholder no longer suggests
  `library/<site>/<manga>`.
- The favorites list re-import answers `409` ("removed during the
  import — skipped") for a favorite that was deleted or transferred to
  another site while its live fetch ran, and writes nothing; a website
  transfer in the same race answers `404`. Before, a re-import
  recreated the favorite.
- `POST /api/favorites` fetches the series first (to seed its known
  chapters, FMD2 parity) and returns `502` if the site cannot be
  reached; no favorite is created then.
- `/api/info` fills the series URL before GetInfo (FMD2 `uData.pas`
  parity), and an anti-bot page or failed fetch is a `502
  upstream_error` instead of an "N/A" series.
- Module rows carry an optional `optionValues` (additive).

**3. Check these settings.**

- `FMD_HTTP_ALLOW_HOSTS` now defaults to `*` in the image and compose
  (any public host; private and link-local IP literals stay refused).
  If you left it unset on 0.4.x to keep module traffic loopback-only,
  set it explicitly to a host list.
- The global proxy and `FMD_HTTP_ALLOW_HOSTS` now apply to every
  **site request**: series info, chapter and page lists, logins, page
  images and covers. A dead proxy fails those requests instead of going
  direct. A site whose images come from an off-list CDN needs that CDN
  in a narrowed allow-list. **Not covered yet** (they connect directly,
  ignoring both settings; see Known issues): module and catalog sync
  (GitHub and the catalog API), the FlareSolverr sidecar, and webhook
  deliveries.
- Favorites with an absolute save-to: their downloads now fail with a
  clear reason in Attention. Edit the save-to to a path relative to the
  library root, then Retry: a favorite's auto-download retries with the
  favorite's current save-to. Manual downloads and rows queued before
  0.5.0 keep their own save-to.
- `FMD_CATALOG_LIVE_CONCURRENCY` is capped at 4.
- Changing `FMD2_LUA_SHA` on an existing data dir now runs a module sync
  at boot (a refused sync keeps the installed tree and logs it).

**4. One-time effects on the first 0.5.0 boot.**

- **Favorites added on 0.4.x are seeded on their first 0.5.0 check.**
  0.4.x stored no known chapters for a new favorite, so the first check
  of such a favorite reported its whole backlog as new (a 1219-chapter
  series: 1219 inbox rows, a digest announcing them and, with
  auto-download on, one download per chapter). On the first 0.5.0 boot,
  every favorite whose known-chapter list is empty is marked once. Its
  next successful check stores the site's current chapter list as known
  and reports 0 new: no inbox rows, no downloads, and the digest does
  not count them. This is what FMD2 and 0.5.0 store when you add a
  favorite. The log shows `favorites: known-chapter seed for …`.
  Chapters that appear after that check are new as usual. Favorites
  that already have known chapters are not touched. Side effect: a
  favorite whose badge showed new chapters on 0.4.x (auto-download off,
  never downloaded) drops to 0 new. Inbox rows 0.4.x already wrote stay,
  and nothing is deleted. To download that backlog, select the
  chapters on the series page, or use **Download all chapters** in the
  browse row menu (chapters already downloaded are skipped).
- Proxy, output defaults and per-module settings are saved in `app.db`
  from now on. Settings an earlier version lost on restart must be set
  once more.
- Download rows a restart failed with "unknown module" are re-enqueued
  once.
- Old `.tmp-` staging folders and legacy work dirs are removed. Existing
  series keep the folder they already use; nothing in the library is
  moved.
- A not-downloaded chapter whose inbox row was already purged may appear
  in the inbox once more, then never again.
- Memory: about +115 MB RSS while the live-scrape walk thread is warm
  (it starts on the first browse and stops after 60 s idle).

### What changed

- **Required reverse proxy** — network guard, write-only secrets,
  bundled Caddy, `docs/REVERSE-PROXY.md` (Caddy, Traefik, nginx,
  Authelia, Authentik, PocketID). A page-image or cover fetch that is
  redirected to another origin no longer forwards `Cookie`,
  `Authorization` or `Proxy-Authorization`. Module requests still do
  (see Known issues).
- **Jobs** — deleting a running job never crashes the server; cancel,
  pause and delete win in every window of a download; one live job per
  chapter; a SIGTERM drain leaves the job resumable.
- **Favorites** — a new favorite seeds its current chapters as known
  (no 1219-chapter backlog); the scheduler always runs, starts after the
  bootstrap and picks up new favorites; checks are single-flight per
  favorite and never resurrect a deleted favorite or revert an edit.
  Auto-downloads carry the favorite's key again, so finished chapters
  merge into that favorite's list; Retry and Resume of an auto-download
  use the favorite's current save-to; transfer and list import never
  write back a stale row.
- **Library** — one folder per series (the whole sanitized title),
  staging outside the library, no overwrite of files the ledger does not
  record, no cross-series relink, a journaled layout migration.
- **Engine** — browsing and login run off the main thread (the
  live-scrape walk on its own thread); cookie updates are never lost or
  reverted; login cookies reach later requests and survive a restart.
- **Live updates** — a stale refetch never reverts a newer update, a
  server restart forces a resync, replays fire no toasts, deletes leave
  no ghost rows.
- **Sync** — catalogs and module trees are validated before they
  replace anything; a broken catalog repairs itself; pin bumps are
  honored; concurrent syncs join.
- **Errors and triage** — a site failure says what failed instead of
  "server unreachable"; Attention shows site names and separates site
  bugs from fmd-web faults.
- **Outbound** — fail-closed proxy and allow-list on every site request
  (sync, FlareSolverr and webhooks are not covered yet: Known issues);
  quickstart installs reach live sites; the first-run bootstrap retries
  with backoff until it succeeds.
- **Versioning and license** — `/healthz`, Settings → About and the
  OpenAPI document report the release version from the root
  `package.json`; license metadata says `GPL-2.0-only`.
- **CI and tests** — every PR into main runs the full 14-gate battery on
  amd64 (`.github/workflows/ci.yml`, the same `gates.yml` as the release
  workflow); flaky tests were fixed and retries reduced; the weekly
  site-liveness workflow builds the workspace before it runs, on Node 24
  (no scheduled run has happened since the fix was merged).
- **TLA+ models** — `tla/` (index: `tla/README.md`): JobLifecycle,
  EngineState, FavoritesPipe, LibraryLayout, SyncInstall, WsBackfill.

### Known issues

- **x64 V8 crash in CI (nodejs/node#67556, open).** The offline vitest
  suite can die with `Check failed: jit_page.has_value()` followed by
  `ERR_IPC_CHANNEL_CLOSED`, about once in 100–300 runs, in Node 24 on
  x64 processes that load Emscripten wasm (wasmoon). Re-run the job; a
  repeat on the same commit is not this flake (`docs/runbook.md`).
- **Known-broken modules: the same set as 0.1.0.** 83 of 454 modules
  carry a known-broken flag (`madara.run_html_load` 76,
  `fmd.subprocess` 3, `webdriver.bypass` 4), shown in-app
  (`known_broken_flags` on `/api/modules`, Settings badges); the list is
  in §3 of the 0.1.0 notes below, and the machine-readable source is
  `server/test/engine/registry/registration-summary.json`. 5 of 417 Lua
  files still fail to register (98.8%).
- Modules do not yet receive saved option values at run time (the engine
  hands Lua the defaults); the values are stored and shown.
- The SSO snippets in `docker/caddy-auth/` are untested against a live
  identity provider.
- Three TLA+ findings stay open (`tla/README.md`):
  - JobLifecycle F6: a hung download stays `running` until a restart.
    There is no watchdog by design, until claim-epoch fencing exists.
  - EngineState F6: the walk thread and the engine thread can run an
    anti-bot solve for the same site at the same time.
  - FavoritesPipe F9: a crash between finalize and `done` can download
    the chapter again.
- With `FMD_HTTP_ALLOW_HOSTS=*`, a public hostname that resolves to a
  private address is not refused (only IP literals are). Narrow the
  allow-list if that matters for your network.
- **Some outbound paths do not use the proxy or the allow-list yet.**
  Module and catalog sync (`server/src/sync/`), the FlareSolverr sidecar
  and webhook deliveries connect directly. With a dead global proxy, a
  module sync still succeeds by going direct. Planned for 0.6.
- **A 0.4.x favorite whose series had no chapters at upgrade** keeps its
  one-time seed marker until a check sees a non-empty chapter list. That
  check marks those first real chapters as known: they are not announced
  in the inbox and not auto-downloaded. Chapters added after that check
  are new as usual. Download those first chapters from the series page.
- **Module requests carry their cookies across a redirect to another
  origin.** When a site's request (info, chapter or page list, login)
  is redirected to a different host, the engine re-sends the module's
  headers and its cookie jar to that host. FMD2 does the same
  (`httpsendthread.pas:642-674`). Only page-image and cover fetches drop
  credentials on a cross-origin redirect. Planned for 0.6.
- The FlareSolverr sidecar (`--profile browser`) publishes port 8191 on
  every host interface. Its API can fetch any URL, so firewall it or
  remove the `ports:` entry if the host is reachable from the LAN (the
  app reaches it on the compose network without it).
- Deleting a running download leaves its work folder under
  `staging/work/` until the next restart, which removes it.
- The CI and release gates do not build the image or render the compose
  files: their container has no docker CLI, so the e2e legs run the
  process-mode twin and `scripts/compose-check.sh` skips. The release
  workflow's `image` job is the first image build
  (`docs/docker-pinning.md`).

### Version string

`package.json` (root and the four workspaces), `/healthz`, the boot log
and the OpenAPI `info.version` read **0.5.0**. The image's
`org.opencontainers.image.version` label comes from the tag
(`FMD_WEB_VERSION`), and the build fails if the tag's core version
disagrees with `package.json`. A release candidate `v0.5.0-rcN` is
therefore labelled `0.5.0-rcN` while `/healthz` reads `0.5.0`. The image
also carries `org.opencontainers.image.revision` (the tagged commit) and
`org.opencontainers.image.source`. (`v0.5.0-rc1` published nothing: the
build then required an exact match. Story 37 fixed that before 0.5.0.)

---

## 0.4.4 — 2026-12-05

**Released:** 2026-12-05 · **Tag:** `v0.4.4` (annotated) · **Commits:**
`4fe53ff` (queue ladder) → `2ec4a54` (evidence) → `6f6231f` (release
notes, release head)

The queue-ordering release. The download queue renders by one
deterministic ladder — running > failed > paused > queued > done or
cancelled, newest change first within a tier — defined once in
`@fmd/contract` and used by the server's paging and the Downloads page.
The active download is always on page 1, and the list re-sorts live as
WebSocket updates land. The cursor's opaque contents changed (no wire
schema change).

**Upgrading from 0.4.3:** repull and recreate the container. No settings
change.

---

## 0.4.3 — 2026-12-05

**Released:** 2026-12-05 · **Tag:** `v0.4.3` (annotated) · **Commits:**
`c4ea0f6` (union search) → `cf94ba2` (release notes, release head)

The search-quality release. The all-sites union search is **ranked**
(exact title > prefix > word boundary > substring > summary/genre-only
matches, chapter count then site name as tiebreaks; zero-chapter and
"Updating" rows sink, never hide), **deduplicated** per (site,
canonical title) — the v1 walk could re-serve rows across pages — and
**visually disambiguated** (cover thumbnails through `/api/cover`, an
"exact match" badge, muted de-prioritized rows). Result rows carry a
`relevance` object and an optional `cover`.

**Upgrading from 0.4.2:** repull and recreate. API clients holding a v1
union-search cursor get a typed 400; start the search again.

---

## 0.4.2 — 2026-12-05

**Released:** 2026-12-05 · **Tag:** `v0.4.2` (annotated) · **Commits:**
`bd74394` (v0.4.1 incident fixes) → … → `8dea037` (release head); 17
commits over 0.4.1

The UX-redesign release, plus the fixes for the first real deployment's
incidents.

### Fixes from the 0.4.1 deployment (`bd74394`)

- The all-sites union search no longer runs the server out of memory on
  the first search after the bootstrap: FTS sidecars are built row by
  row and catalog hashing streams.
- The client renders a typed error, instead of crashing, when the server
  drops a request or a proxy answers 502/504.
- The published image serves the SPA without `FMD_STATIC_DIR` (it
  defaults to the bundled `/app/web/dist-web`).

### UX workflow redesign

- Every empty state names its next action; one shared install-progress
  experience for every catalog install.
- The first-run welcome flow and the webhook settings UI.
- One word per concept: user-facing copy says "site".
- The sites registry marks mirror groups (×N); primary navigation is six
  destinations (Library under Downloads).

**Upgrading from 0.4.1:** repull and recreate. An explicit
`FMD_STATIC_DIR` still overrides the default.

---

## 0.4.1 — 2026-12-03

**Released:** 2026-12-03 · **Tag:** `v0.4.1` (annotated) · **Commits:**
`81003c5` (hotfix, release head)

A hotfix: the 0.4.0 image crashed at boot on Node 22.14 (the bundled
undici needs `node:zstd`, Node 22.15+). Both Dockerfile stages now pin
`node:24-bookworm-slim` by registry digest, the toolchain the release
gates certify. No application changes.

---

## 0.4.0 — 2026-12-03

**Released:** 2026-12-03 · **Tag:** `v0.4.0` (annotated) · **Commits:**
`ce346ec` (release pipeline) → … → `9830f16` (release notes, release
head); 21 commits over 0.3.2

- **First-run onboarding.** The empty inbox carries a first-run card:
  pick site catalogs from a curated starter set, see where files go,
  optionally set a webhook. Skippable and re-openable from Settings.
- **All-sites search.** The "no catalog installed" wall of ~350 badges
  collapses into one summary chip with a disclosure.
- **A tag push publishes.** `.github/workflows/release.yml` runs the
  full gate battery on the tagged commit, then pushes the image to
  `ghcr.io/lenaxia/fmd-web` (exact tag, `vX.Y` alias and `latest` for
  the newest stable), with an SBOM, and creates the GitHub Release from
  the CHANGELOG section. Red gates publish nothing.

**Upgrading from 0.3.2:** install from the published image (README
quickstart) or rebuild. The data volume is release-agnostic.

### Version string

Through 0.4.4 the server reported `0.1.0` (a hard-coded constant) and
the workspace `package.json` files lagged; release identity lived in the
tag. From 0.5.0 the root `package.json` is the single source of truth
(above).

---

## 0.3.2 — 2026-11-20

**Released:** 2026-11-20 · **Tag:** `v0.3.2` (annotated) · **Commits:**
`4836887` (live HTTPS egress, range base) → `62dcd4e` (search scope +
preferred sites) → `121ed33` (picker-star touch floor) → `83b7f0d`
(pipe health) → `1324e65` (visual-baseline close-out) → `98915be` (single webhook) → `1679ca6` (triage surface) → `22b4192`
(inbox home) → `790eebf` (inbox remediation) → `cbd8028` (e2e
phase-3 spec alignment — release-charter amendment 2) → `8cf8f8c`
(inbox-shell e2e remediation: visual baselines + a11y cycle + arrival
retarget — feature head) → the release-notes commit (release head);
46 commits over 0.3.1 (45 feature + the release-notes commit)

The "works for real" release. Where 0.3.1 fixed the registry and the
auth token, 0.3.2 makes the app actually work against live sites —
downloads end-to-end, a server that stays responsive when a site
hangs, real cover art — and adds the migration path from a desktop
FMD2 install, library file truth, dead-site visibility, and a
paste-URL front door. The pipe-with-an-inbox lanes land too: per-host
pacing, a single outbound webhook, an Attention triage screen, and an
inbox home for new chapters. One BREAKING change: password auth is
removed.

### BREAKING — token-only authentication (`52166e0`, `be654a4`, `f1bf8d5`)

The optional-password mode is removed. The single API token (0.3.1's
*arr semantics: generated on first boot, rotatable in Settings) is
now the app's **only** credential. User authentication belongs at the
edge — front the app with a reverse proxy (authelia / authentik /
PocketID) as the README's auth note describes. Deployments that set
`FMD_WEB_PASSWORD` must move authentication to the proxy; scripts and
automation use the token.

### Live sites work end-to-end (`4836887`, `513ddfb`, `0818ec2`, `eab3f1f`)

- **Real HTTPS egress.** The live module engine previously hard-refused
  https and non-loopback hosts — every live GetInfo, search, and
  download failed in every deployment while the offline suite stayed
  green. The transport now performs TLS-verified https with SNI
  directly and through HTTP-CONNECT and SOCKS tunnels.
- **The download pipeline works on real sites.** A fresh connection
  per request (CDN idle-timeout parity), Duktape `ExecJS` results
  marshaled exactly as FMD2's `duk_safe_to_string` renders them,
  `BeforeDownloadImage` module headers reaching hotlink-checking CDNs
  (the FanFox Referer), protocol-relative image URLs massaged, and
  enqueue canonicalizing the manga URL so the downloaded-chapters
  ledger matches `/api/info`. Proven live: FanFox chapter → packed
  file in the library, marker set.
- **One hung site no longer freezes the server.** Module dispatch ran
  on the main event loop, so a silent origin stalled the whole API —
  the Downloads page, even `/readyz` — for the full 15 s request
  budget per hop, with no download running at all. The engine
  substrate now lives on a persistent worker thread (the designed
  §5.12 topology): the API stays responsive, worker ops run to their
  budgets, a wedged worker is recycled. A follow-up fixed chapter
  hooks that take no task snapshot (FanFox's image path).

### Import from FMD2 (`d57f156`, review chain `ae5fb4d`–`3c6a8cf`)

Bring a desktop install over: upload `db.sqlite` + `config.json` (or
a zip of the whole data dir), preview exactly what maps — favorites,
downloaded chapters, accounts, settings — then apply. Unmapped sites
are listed, credentials are opt-in and never echoed back, re-import
is idempotent and merges case-insensitively, and FMD2's encrypted
stores are decrypted with the FMD2 key. Documented in the USER-GUIDE
("Bringing over a desktop install") with the not-imported list.

### Library file truth and the flat layout (`99c5edd`, `c7ee640`, `26318fa`)

- Every chapter file carries a stat-verified state — **downloaded**
  (ledger row and file present), **missing** (row, file gone),
  **orphan** (file, no row) — re-verified lazily when stale, with the
  verification age visible in the UI.
- **Rescan library** walks the downloads root and re-links files that
  moved within it (exact filename, or the app's own naming slot);
  ambiguous matches deliberately surface as an orphan+missing pair
  for the operator to resolve — never a guess. The diff report
  (re-linked with former paths, missing, orphans, counts) persists.
- A per-title **Files** section lists chapter, filename, size, date,
  state, and copy-path — metadata only; no endpoint serves file
  bytes, and every path is realpath-clamped to the library root.
  The Library page gains All / Missing / Orphans filter chips.
- Series folders are now flat — `<libraryRoot>/<manga>/<file>` — with
  a `[module]` suffix only on duplicate titles (first writer keeps
  the clean name); existing trees migrate once on boot.

### Site availability (`b8de66f`)

Dead sites (parked domains, Cloudflare 523, DNS gone) are identified
as a byproduct of normal traffic through one conservative
classification seam: transport-class failures and 5xx/523 write
`unreachable` with a reason; successful answers write `reachable`;
4xx (anti-bot) writes nothing. Settings→Websites shows a Last-check
status column with All / Reachable / Unreachable / Unknown filters
and a manual per-row Check; the site picker dims unreachable rows
while keeping them fully clickable, with a client-local
Hide-unavailable toggle. Batch probing is deliberately not built
(anti-bot risk) — documented deferral with a revisit trigger.

### Covers render — same-origin cover proxy (`70d67da`)

Module cover URLs are absolute CDN links a browser behind the strict
CSP can never load. A same-origin, module-validated `/api/cover`
proxy now fetches them with the module's own HTTP posture (Referer,
UA fallbacks), caches them on disk keyed by the token-free URL, and
serves them with CSP unchanged. The manga hero and the favorites grid
(which now stores and shows cover thumbnails) display real art; the
preview tunnel's manifest 401 is also mitigated.

### Favorites composite-id + PWA install fixes (`77b8dc7`)

Toggling auto-download on an existing favorite 404'd behind proxies
that decode `%2F` — both the encoded and decoded id shapes now
resolve. The web manifest is served as `application/manifest+json`
(browsers refused to parse `application/octet-stream`), so PWA
install works; a contract test pins the static/auth gate ordering.

### UX audit P1+P2 and the favorites rebuild

Back-navigation context restored after in-app navigation, honest
metadata nulls (no more "null" in the manga header), a jargon gate on
error copy, real library dates, Settings wayfinding; loading
skeletons and consistent chrome, mobile and a11y polish,
downloads/library file management, and the em-dash sweep. The
favorites page is rebuilt title-primary with one kebab action
column. (`0c306a8`, `343e95c`, `ae5fb4d`, `8684f2a`, `70762d7`,
`3c6a8cf`, `ac88d9a`, `ae4b1e1`, `f4b0ed8`)

### Paste-URL add — the universal front door (`4635bfc`)

Paste any series URL into the always-present box on the search home
(or use the command palette's "Add manga by URL"): it resolves to its
module, previews title / cover / alt titles, and follows with a
single decision — Follow, or Follow + auto-download. An
already-followed series shows "Already in your Favorites" instead of
re-asking; a racing conflict lands as the same friendly state.

### Search scope + preferred sites (`62dcd4e`, touch-floor fix-up `121ed33`)

- The search home's scope selector: **all sites** (answered entirely
  from the local FMD2-DB catalog index — zero network), **Preferred**
  (your starred sites, in your order), or an explicit multi-select.
  The scope lives on the URL (`?scope=`, `?picks=`) and survives
  back/forward navigation.
- Catalog-less sites under an explicit scope are scraped live with a
  concurrency-capped, cancellable fan-out (never a synchronized
  all-sites blast); per-site results stream in progressively and
  abort when you navigate or retype. Repeated queries hit a short TTL
  cache; a preferred-sites change invalidates it immediately.
- Star sites in the site picker to build the one global allowlist —
  persisted server-side (shared across devices), rendered as a pinned
  Preferred group in canonical order, with dead sites dimmed but
  never hidden. The star meets the 44px touch-target floor
  (`121ed33`, the release-gate audit's catch).

### Pipe health — pacing, retry backoff, missing-chapter check (`83b7f0d`)

- Favorites checks and download jobs that target the same site are
  spaced by a per-host pacer (a conservative fixed cadence), so a
  sweep over many favorites — or concurrent downloads — never arrives
  at one origin as a burst; different sites proceed fully in
  parallel.
- Failed downloads retry on an exponential backoff with jitter,
  capped at 24 h: the retry state stays visible for the whole wait,
  the queue slot is freed meanwhile so other work proceeds, and a
  cohort of failed jobs on one host cannot re-align into a burst.
- Each favorite's row menu gains **Check missing chapters** — the
  reverse of the new-chapter diff: a paced live check that reports
  which chapters you have downloaded but the site's current list no
  longer contains (FMD2's FCheckMissing). Report-only by
  construction — the downloaded ledger is never rewritten, and the
  report dialog offers no destructive action.

### Single outbound webhook (`98915be`, gate remediation `e6415a8`)

The pipe's push half: ONE generic JSON POST destination — configure
the url, an optional secret, and per-event-class toggles in Settings,
then verify with the test-send action. Event classes:
`chapter.downloaded` (individual, per finalized chapter),
`favorites.digest` (one summary per completed check sweep), and
`failure.digest` (per-site check failures coalesced into 15-minute
windows — a dead site with 50 favorites produces ONE entry, never 50).
With a secret, every attempt carries an `X-FMD-Signature`
HMAC-SHA256 header. Delivery is fire-and-forget with 2 retries then
drop — advisory and lossy-tolerated, the inbox remains the source of
truth. Bridge to chat/push services yourself; a grep gate keeps
per-channel adapter code out of the tree.

### Triage surface — one Attention screen (`1679ca6`)

Failed downloads grouped by cause, never per-chapter noise: four
groups in a fixed order — site down (joined onto the availability
record the pipe already observed, cross-linked into the Settings
registry), anti-bot / bypass-unavailable, rate limited, and other.
Each group carries a paced **Retry all** that funnels every row
through the same per-job retry path the downloads tab uses, so
per-host pacing applies to retries exactly as to fresh work.
Availability never gates an action: a dead site dims its rows and
explains itself while every retry stays clickable. A healthy state is
an explicit empty state that celebrates doing nothing. Reachable from
primary nav on desktop and mobile (the `Attention` tab).

### Inbox home — the new-chapters feed (`22b4192`, remediation `790eebf`)

Home becomes what the product identity says it must be: a
reverse-chronological feed of what arrived. One row per detected new
chapter (cover thumbnail, title, chapter label, site, arrival time)
with per-chapter seen state, one shared **Caught up** bulk action, and
an archive of acknowledged entries for a rolling 30 days. Seen state
is server-side — a single-user instance, so caught up once means
caught up everywhere; marking read on one device never replays on
another. Detection derives from the one check-engine path
(scheduler sweeps, manual check-now, batch checks); the feed
celebrates being caught up, `#/browse` keeps every existing deep link
working, and webhook notifications complement but never gate it.

### Diagnosability and ops

- `net_problem` failures now carry the upstream cause in the error —
  "(HTTP 500: timeout)" for a slow origin, "(HTTP 405: Method Not
  Allowed)" for a parked domain — instead of failing silently
  (`6beb4d5`).
- The global proxy editor is an inline-expand box in
  Settings→Websites — no more bottom drawer (`b83db04`).
- A weekly site-liveness workflow picks a random series per enabled
  site, downloads one chapter through the real pipeline, and flags
  sites that warn three weeks running (`a7635ef`).
- The post-0.3.2 product direction — "a pipe with an inbox" — is
  recorded as a decision record in `docs/DESIGN-NORTHSTAR.md`
  (`359c20a`).

### Version string

Matching 0.2.0/0.3.0/0.3.1 precedent, the workspace `package.json`
version remains `0.1.0`; release identity lives in the annotated git
tag and the GitHub release.

---

## 0.3.1 — 2026-11-18

**Released:** 2026-11-18 · **Tag:** `v0.3.1` (annotated) · **Commits:**
`ee88e78` (websites-rebuild) → `7442b5f` (hotfix, release head)

A hotfix release on top of 0.3.0, carrying the Settings→Websites
registry rebuild that landed underneath it.

### Hotfix — search, /api/info, and API-token auth (`7442b5f`)

- **Union search survives upstream typos.** All-sites union search
  returned HTTP 500 when any module in the sweep shipped an invalid
  catalog id (a real upstream occurrence). Invalid-catalog-id modules
  are now gracefully excluded from the union instead of failing the
  whole request.
- **`/api/info` resolves host-relative catalog links.** Catalog results
  may carry links without a scheme/host; the API now joins them against
  the module's `RootURL` — FMD2 `MaybeFillHost` parity — fixing series
  pages that failed to load when reached from search or catalog
  listings.
- **API token decoupled from password auth (*arr semantics).** The
  single app-wide API token is auto-generated on first boot and rotates
  whenever password auth is switched off; the credential gate keys on
  the password only; the websocket is open when password auth is off.
  Reverse-proxy deployments (authelia, authentik) are first-class:
  authenticate at the edge, script against the token.
- **UI fixes.** Settings→API always renders (previously could fail to
  render before first token generation); Accounts lists enabled sites
  only.
- **Test seam closed.** A real-server/real-client contract test now
  covers `/api/info`, closing the drift seam left by the mocked e2e.
- **Docs.** Runbook §API-token and `docs/API.md` updated for the
  token/auth split.

### Settings→Websites rebuild (`ee88e78`)

- Faceted module registry: language chips (with `-Scanlation`
  collapsed), H-status, and needs-setup / AccountSupport filters, each
  with live counts.
- Global enable-all/disable-all scoped to the active filter.
- Proxy editor collapsed into a drawer.
- Language distribution visible at a glance.
- Union-spec race fix (union search spec vs. registry provisioning).

### Version string

Matching 0.2.0/0.3.0 precedent, the workspace `package.json` version
remains `0.1.0`; release identity lives in the annotated git tag and
the GitHub release.

---

## 0.1.0 — 2026-11-15

**Released:** 2026-11-15 · **Version:** 0.1.0 · **Image:** `fmd-web:0.1.0`
(build: `FMD_WEB_IMAGE_TAG=0.1.0 docker compose -f docker/compose.yml build app`;
the image carries `org.opencontainers.image.version=0.1.0`)

fmd-web is a Dockerized web rebuild of FMD2 (Free Manga Downloader 2)
that runs FMD2's Lua site-module ecosystem and the FMD2-DB catalogs
**unchanged** (DESIGN.md v5). This is the first release (Phase-0 →
Phase-5 complete).

Release documents:

| Artifact | Where |
|---|---|
| Changelog | `CHANGELOG.md` |
| Design (v5) + D-decisions | `DESIGN.md` |
| Per-binding compat tracker (gate-regenerated) | `docs/COMPAT.md` |
| Corpus machine report (golden-pinned) | `docs/corpus-report.json` |
| Release CI gate log (full, both e2e phases) | `docs/ci-gate-0.1.0.log` |
| Operations runbook | `docs/runbook.md` |
| Base-image digest pinning | `docs/docker-pinning.md` |
| Design reviews (v1→v5) | `docs/REVIEW-001..004-design-review.md`, `docs/REVIEW-velvet-pulley-prosper.md` |

---

### 1. Release CI gate — final status

`scripts/ci.sh` (full release gate) — **exit 0**; committed output:
`docs/ci-gate-0.1.0.log`.

| Step | Scope | Result |
|---|---|---|
| `contract:check` | Pascal extractors vs `contract.json` vs generated bindings (incl. all 22 binding rows, `BINDING_ROWS` gate) | PASS |
| `lint` | typescript-eslint strict, zero warnings policy | PASS |
| `typecheck` | `tsc -b` strict monorepo | PASS |
| `test` | unit + integration — one offline suite (DESIGN.md §13): **1597 tests / 149 files** | PASS |
| `corpus` | full seed replay vs FPC oracle: **912/912 (100%)** across 65 modules, floor ≥99%, zero undocumented mismatches; `docs/COMPAT.md` + `docs/corpus-report.json` byte-stable vs committed | PASS |
| e2e **phase-2** | compose stack (docker) or process twin: `docker compose config` render asserts (vendored pinned CLI — daemon-less), bootstrap-watch (D20 banner), wait-on `/readyz`, browse → search → live info → dry-run → Downloads; evidence: mock request log (zipball/commits/catalog/site — the ONLY upstream traffic), non-root uid 1000, digest/SBOM record. Ran in **process mode** (no docker daemon in the release environment; documented twin, same fixtures/mock/entry/specs) — drains 39 ms | PASS |
| e2e **phase-3** | + download gate: enqueue → WS progress → pack → library listing → artifact zip central-directory validation → slow-image cancel/resume (mock request-count asserted) → injected-500 retry recovery; SIGTERM drain ≤30 s with flush logs, clean exit 0 — drain 71 ms, all 3 phase3 scenarios green in both runs | PASS |
| `--live` smoke | optional (explicit flag only; never unattended) — nightly rotating sample harness, `server/tools/smoke/run.ts` | not part of this gate (by design) |

No gate item is red. One release-gate fix landed during this sweep:
`p256GenerateKeyPair` zero-pads the private scalar when node returns the
minimal-BIGNUM encoding (leading-zero key, ~1/256 of generations) —
previously a non-deterministic `false` return vs the Pascal 32-byte raw
contract; now covered by a 128-generation regression sweep
(`server/test/engine/shims/crypto-ciphers.test.ts`).

---

### 2. D1–D21 decision implementation status

Final sweep: every DESIGN.md decision is **implemented** unless marked
**deviated** (with reason). Source of truth: `DESIGN.md` §"Decisions"
table; per-binding details in `docs/COMPAT.md`.

| # | Decision | Status | Evidence |
|---|---|---|---|
| D1 | Corpus ground truth via FPC console harness (internettools + FLRE linked, desktop capture cross-check) | implemented | `corpus/harness/` (Makefile `harness`), fixtures for all seed families incl. MangaPlus protobuf + EHentai account modules |
| D2 | Anti-bot: stub default + known-broken flags; opt-in `browser` profile; global antibot serialization | implemented | `docker/compose.yml` `--profile browser` (digest-pinned FlareSolverr + healthcheck, `scripts/compose-check.sh` asserts); AntiBotInterceptor single-flight + cookie persistence (`server/test/engine/state/antibot*.test.ts`, real FMD2 bypass scripts integration-tested) |
| D3 | v1-broken sites acceptable, published via capability flags; ≥95% register target | implemented | **98.8% register rate** (412/417 files, 454 modules) with per-file isolation; flags in `/api/modules` + Settings badges (`server/src/engine/registry/capabilities.ts`) |
| D4 | Desktop data compatibility: one-shot import commands (modules.json, downloadedchapters.db, EncryptString migration) | implemented | favorites/modules import API (`server/src/api/routes.ts`, `schemas.ts`), account-store EncryptString-compat crypto (`server/src/accounts/account-store.ts`); `docs/evidence-config-switches.md` |
| D5 | Filename/path semantics: deliberate Windows-desktop parity + `--normalize-paths` opt-out | implemented | single `applyFileNamePolicy` choke point in `@fmd/contract`; byte-identical goldens with flag unset (`server/test/jobs/library/filenames.golden.test.ts`, 41 golden cases) |
| D6 | Wasmoon OOM policy: quarantine → rebuild → retry once → `engine_oom` | implemented | engine supervisor + `engine_oom` terminal job error (`server/src/engine/events/supervisor.test.ts`) |
| D7 | Catalog write policy: read-only ATTACH; FTS sidecar keyed by `db_sha`, double-buffered | implemented | catalog service (`server/src/catalog/`), FTS keyed by db SHA (`server/test/catalog/`) |
| D8 | Favorites: `uFavoritesManager.TFavoriteThread.DoCheck` parity (live GetInfo, set-difference, dual-write) | implemented | favorites engine + scheduler (`server/src/jobs/favorites/`, merge/filename goldens) |
| D9 | Upstream trust: pins bump via PR + module-diff report; CI smoke on candidate pin; auto-bump disabled | implemented | SHA-gated sync (`server/src/sync/modules/`), `module-diff.golden.test.ts`; bump = deployment act (runbook) |
| D10 | `SelectedLanguage` fixed 'en' (captions only) | implemented | `fmd.env` shim (`server/src/engine/shims/lua-require.ts:97`) |
| D11 | Dropped-units cost accounting: deferrals recorded with module counts | implemented | `docs/COMPAT.md` deferred rows carry cost + phase (uFavoritesManager → Phase-4, uDownloadsManager → Phase-3 — both since implemented; remaining deferrals are scope-outs, not silent drops) |
| D12 | Same-module concurrency: shared per-module state service, per-worker engines | implemented | shared-state service + SHA-gated `module_state` persistence (`server/src/engine/registry/`, `capabilities.ts`) |
| D13 | zstd: omit from `Accept-Encoding` by default (advertise only what we decode) | implemented | `Reset`/`ResetBasic`/`AcceptImage` header sets (`server/test/engine/shims/http-headers.test.ts`) |
| D14 | "Popular" → `/latest` (jdn DESC) + `/title`; no popularity data exists | implemented | API routes + OpenAPI snapshot test |
| D15 | `DoCheckMissing` out of v1; favorites-import covers transfer-favorite | **deviated → by design (scope-out)** | DESIGN.md §1 non-goals; transfer-favorite case ships via D4 import command |
| D16 | PDF/memory packing: streaming/append writers, disk-backed, 512 MB/job budget, retryable `pack` failure | implemented | `server/src/jobs/packers/` + library goldens |
| D17 | `pb` (lua-protobuf): protobufjs-backed preload shim, `load` = (ret, pos) | implemented | `server/src/engine/shims/pb-protoc.integration.test.ts` (real `utils/protoc.lua` + MangaPlus.proto end-to-end), `docs/evidence-pb-fidelity.md` |
| D18 | zstd add-on trigger: nightly smoke auto-detects undecoded bodies; ≥2 affected modules/week flips it on | implemented (as policy + harness) | smoke harness detects body/content-type mismatch (`server/tools/smoke/`); trigger procedure in `docs/runbook.md` |
| D19 | WS backfill bound: ring 1000 events/job, 15 min age; older → resync hint | implemented | `server/src/api/ws/` ring buffer (`ring-buffer.test.ts`), SPA backfill state machine (`web/test/ws-backfill.test.ts`) |
| D20 | First-run bootstrap: auto module+catalog sync on empty data dir; disable via env; explicit empty-state UI | implemented | runtime assembly bootstrap stages (`server/src/runtime/`), `FMD_BOOTSTRAP_DISABLE=1` short-circuit, bootstrap-watch e2e + banner tests |
| D21 | WS slow consumers: per-subscriber bounded queue, drop-oldest + contiguous `gap` marker | implemented | `server/src/api/ws/hub.ts` gap markers (`web/test/ws-contract-drift.test.ts`) |

**Summary: 20 implemented, 1 deviated (D15 — the designed v1 scope-out,
documented in DESIGN.md §1 non-goals; its user-facing replacement, the
favorites-import command (D4), is implemented).**

---

### 3. Known-broken modules (published in-app + here)

The D2/D3 known-broken set is surfaced at runtime: `GET /api/modules`
carries `known_broken_flags` per module, and the web Settings page
renders per-module capability badges. At release, **83 of 454 modules**
carry a known-broken flag, in 3 groups:

| Flag | Cause | Modules | Count |
|---|---|---|---|
| `madara.run_html_load` | Madara-template `run_html_load` flow requires browser-side execution the stub cannot perform | see list below | 76 |
| `fmd.subprocess` | module shells out to external programs (FMD2 parity would require a subprocess surface — D2 stub) | Comix, Raijin Scans, The Blank | 3 |
| `webdriver.bypass` | anti-bot bypass drives a real WebDriver | HDoujin Galleries, MangaDotNet, OniSaga, Schale Network | 4 |

`madara.run_html_load` (76): 3asq, AllPornComic, Apoll Comics, Aqua
Manga, Bokugen Translation, Borat Scans, BrainRotComics, CartoonPorn,
DoujinHentai, Dragon Tea, DragonTranslation, EmperorScan, Ero18x,
GDScans, Gourmet Scans, Hades Scans, Ichi the Witch, InfraFandub,
Inventario Oculto, KS Scans, KissMangaIN, KlikManga, KomikUp,
LHTranslation, Lector KNS, LectorManga, LeerManga, Lily Manga, MGKomik,
MadaraDex, Manga District, Manga18FX, Manga1st, MangaForFreeCom,
MangaForFreeNet, MangaGG, MangaLivre, MangaOwl, MangaRead, MangaSushi,
Manhastro, ManhuaPlus, Manhuaus, Manhwa Toon, Manhwa Toons, Manhwa18Cc,
Manhwa68, ManhwaClub, ManhwaHub, ManhwaTop, ManhwaZ, Milftoon, Mundo
Manhwa, Niji Translations, Porn Comic, Ragnarok Scanlation, S2Manga,
SleepyTranslations, SpiderScans, TaurusManga, TempleScanEsp, ToonGod,
Toonily, TopComicPorno, Traducciones Amistosas, UpKomik, WeAreHunger,
Webdex Scans, WebtoonXYZ, WuxiaWorld, Xmanhwa, YakshaComics, YakshaScans,
ZinManga, شبكة كونان العربية (detectiveconanar), مانجا ليك (Lekmanga).

Mitigations: the §5.11 `browser` profile (FlareSolverr sidecar,
`docker compose --profile browser up`) satisfies the bypass-family
flags for deployments that opt in; the madara flag remains
run-flow-bound (D2 documented limitation). Machine-readable source:
`server/test/engine/registry/registration-summary.json`
(`d3KnownBroken`).

Additionally, 5 of 417 lua files fail to register (per-file isolation,
**98.8%** register rate) — their errors are logged at sweep time and
gated by the ≥95% D3 target; they are not silently dropped (D11).

---

### 4. COMPAT.md summary

`docs/COMPAT.md` is the per-binding-unit tracker, **regenerated by the
corpus gate** (byte-stable; a stale artifact fails CI):

- Binding statuses use the gate vocabulary; **zero `unknown`** statuses
  at release (final-sweep assertion, this document §6).
- Corpus replay: **912/912 expressions pass (100%)** vs the FPC
  oracle across the seed modules (plain XPath, JSON-API, Madara,
  Duktape, imagepuzzle, bypass, MangaPlus protobuf/`pb`, account
  modules, fill-list collectors). Gate floor: ≥99% + zero undocumented
  mismatches.
- Documented behavioral divergences (v0 section): known FMD2 quirks
  reproduced rather than "fixed", each with the FMD2 source line —
  e.g. EHentai `.x` unknown-field read erroring identically via
  LuaClass `__index` semantics.
- Shims with full-surface notes: `fmd.crypto` (X25519/P-256/
  SecretStream/AES), HTTP (§5.4: cookies, redirects, SOCKS, per-host
  gates, egress policy), `fmd.gzip`, `fmd.pcre2`, `fmd.logger`, `pb`.

---

### 5. Compose hardening verification

Verified by the release gate's compose leg (`scripts/compose-check.sh`,
real `docker compose config` render + assertions) and the e2e evidence
artifacts; runbook procedures: `docs/runbook.md`.

| Hardening item | Implementation | Verification |
|---|---|---|
| Non-root | `USER node` (uid 1000) after setup; `/app/data` chowned; runtime entry runs as `node` | Dockerfile contract grep (compose-check) + e2e asserts `id -u != 0` inside the container (`non-root-id.txt` artifact; process twin asserts the server uid) |
| Digest-pinned base image | `library/node:22.14.0-bookworm-slim` at 0.1.0 (since 0.4.1 the base is `node:24-bookworm-slim`, digest-pinned in the Dockerfile `FROM` lines — see `docs/docker-pinning.md`; exact minor; CI swaps the resolved `@sha256:` digest — recorded + registry-freshness-checked) and `flaresolverr:v3.3.21@sha256:f104…` in the browser profile; e2e mock pinned by digest | `docs/docker-pinning.md` (digests + resolution dates); compose-check asserts the mock pin AND the flaresolverr pin; registry digest re-checked at gate time (fresh 2026-11-15) |
| Healthcheck | Dockerfile `HEALTHCHECK` against `/healthz` (liveness); compose e2e gates test startup on `/readyz` (readiness, D20-aware) | Dockerfile contract grep + `wait-on /readyz` step green in both e2e phases |
| SIGTERM drain drill | bounded drain ≤30 s (`stop_grace_period: 30s`): stop-accepting → queued-job flush logs → catalog close → engine dispose → **exit 0** | Drill executed per e2e run (both phases, 39 ms / 71 ms): millisecond-timed drain, all five flush log lines asserted, clean exit 0 recorded (`drain-ms.txt`, `app-exit.txt` artifacts) |
| Volume permission notes | named volume `app-data:/app/data`; the image pre-creates + chowns `/app/data` so the named volume inherits `node` ownership on first use; bind-mount deployments must `chown 1000:1000` the host dir (runbook "Volumes & permissions") | runbook procedure + Dockerfile `chown node:node /app/data` |

---

### 6. Final sweep checklist (recorded)

- [x] All D1–D21 decisions marked implemented / deviated-with-reason (§2)
- [x] `docs/COMPAT.md` binding statuses contain zero `unknown` (§4;
      vocabulary: implemented / partial-gap-documented / deferred)
- [x] Known-broken list published **in-app** (`/api/modules` capability
      flags + Settings badges) **and** in these release notes (§3)
- [x] Full CI gate exit 0, all suites incl. both e2e phases (1597 unit +
      integration tests; 912/912 corpus; Playwright bootstrap-watch,
      main, and all 3 phase-3 scenarios green ×2) — log committed as
      `docs/ci-gate-0.1.0.log` (§1); no red gate items
- [x] Compose hardening verified + recorded (§5)
- [x] Version 0.1.0 stamped: `package.json` (+ all 4 workspace
      packages), Dockerfile `LABEL org.opencontainers.image.version`,
      release image tag mechanism (`FMD_WEB_IMAGE_TAG`), `fmd.env`
      Lua `Version` surface, `CHANGELOG.md` entry (§1/§5)
- [x] Docs complete and current: README (quickstart, screenshots
      placeholder, REVIEW-001..004 + REVIEW-velvet-pulley-prosper
      referenced), `docs/runbook.md`, `docs/COMPAT.md` (gate-current),
      `DESIGN.md` revision log updated for this release
