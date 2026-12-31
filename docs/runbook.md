# Runbook

Operational procedures and troubleshooting for the fmd-web container
(DESIGN.md §9–§11, §4 observability, §5.11 sidecar). Ops-relevant env
surface first, then the procedures.

- Data dir: `FMD_WEB_DATA_DIR` (default `/app/data`, volume `app-data`).
  Layout: `app.db` (queue + library, WAL), `lua/` (synced module tree),
  `catalogs/<ID>.db` + `catalogs/<ID>.meta.json` (install receipts),
  `fts/<ID>.db` (FTS sidecars), `library/` (packed chapter artifacts),
  `sync-state.json` (module pin), `bootstrap-state.json` (first-run
  marker), `covers/` (cover cache), `downloads/` +
  `staging/` (in-flight chapters), `sync/` (batch state), `tmp/`
  (scratch, self-cleaning), `secret.key` (settings-secret key when
  `FMD_WEB_SECRET` is unset). Full table: Backup / restore.

## Health: /healthz vs /readyz (§10)

- `GET /healthz` — LIVENESS. Process up, version reported, always 200
  while the process answers. It never inspects data: restart cannot
  heal a corrupt catalog, so liveness must not flap on data faults.
  Docker healthcheck + process supervisors key on this.
- `GET /readyz` — READINESS. 200 only when ALL of:
  1. `app.db` opens and answers (`SELECT 1`) — the queue/library db;
  2. every `catalogs/*.db` is ATTACHABLE (read-only open + schema
     probe; per-file probe results are cached by size+mtime, so any
     byte-level change — including corruption — re-probes on the next
     scrape);
  3. the lua tree exists with ≥1 `.lua`/`.luac`.
  503 + a human `reason` otherwise: the D20 first-run bootstrap stage
  while booting a fresh data dir (`bootstrap: modules…`); on a restart
  or upgrade of an existing data dir the same stages say `startup:`
  instead (`startup: starting…`, `startup: modules…`,
  `startup: registry…`, `startup: catalogs…`,
  `startup failed (attempt N): …`, `startup cancelled (shutdown)`) —
  a restart only re-checks the
  installed catalogs, it is not a first run; bootstrap failure detail
  while it backs off (`bootstrap failed (attempt 3): fetch failed —
  retrying in 6s …`) and on the next attempt (`bootstrap: modules…
  (attempt 4; last failure: fetch failed)`), or
  the failing probe family (`catalogs (…/X.db): file is not a
  database`). The SPA bootstrap banner polls /readyz and renders the
  reason.
- `GET /api/metrics` — Prometheus text exposition (v0.0.4). Series:
  `fmd_queue_depth{lane}` / `fmd_jobs_state{lane,state}` (live gauges),
  `fmd_jobs_enqueued_total` / `fmd_jobs_claimed_total` /
  `fmd_jobs_terminal_total{lane,state}` / `fmd_job_failures_total{lane,kind}`,
  `fmd_module_requests_total{module,outcome}` +
  `fmd_module_request_latency_seconds` (histogram, §15),
  `fmd_corpus_pass_rate{module}` (§15),
  `fmd_engine_pool_rss_bytes` + `fmd_gc_pause_{count,seconds}_total{kind}`,
  `fmd_sync_operations_total{kind,outcome}` / `fmd_sync_in_progress{kind}` /
  `fmd_sync_progress_ratio{kind}` / `fmd_sync_last_success_timestamp_seconds{kind}`,
  `fmd_log_expression_{warns,suppressed}_total`,
  `fmd_favorites_scheduler_stalled` (1 = favorites exist and no scheduled
  check has started for 3 × the interval + jitter; the log carries one
  `favorites: warning: … looks stalled` line per stall),
  `fmd_favorites_scheduler_last_check_timestamp_seconds` and
  `fmd_favorites_scheduler_list_failures` (consecutive passes that could
  not read the favorites from app.db; one `favorites: scheduler could not
  list the favorites` line per streak, retried every 60 s).
  Scrape with any Prometheus; alert on queue-depth-per-lane growth,
  `fmd_job_failures_total{kind="worker_stalled"}` deltas and
  `fmd_favorites_scheduler_stalled == 1`. Without Prometheus, the webhook
  sends the same signal: one `health.degraded` (`cause`
  `scheduler_stalled` or `db_unavailable`, the latter after 3 failed
  passes in a row) per episode and one `health.recovered` when checks run
  again (docs/API.md "Webhook").

## Logs (§4, structured JSON + plain lines)

The log is MIXED — parse it line by line and keep what parses:

- Structured lines: one JSON object per line on stdout,
  `{ "ts": RFC3339, "level": debug|info|warn|error, "msg", "module"?,
  "event"?, … }` (`job_failed`, `audit`, `expression_failure`,
  `library_path_migration`, …). `module` is the 32-hex module id —
  filter/group by it to correlate a site module's engine calls. Settings
  → Diagnostics switches them off or raises the minimum level, live
  (at `warn` the `info`-level `audit` lines are dropped too).
- Plain `fmd: …` lines on stdout — still the majority of a normal boot:
  bootstrap/startup stages, the egress and auth posture, the network
  guard, favorites checks, the SIGTERM drain. They are always written
  (the Diagnostics switch does not apply) and compose log assertions
  key on them.
- Bare `[http-transport] …` (transport errors, timeouts) and
  `[engine-thread] …` lines on stderr, without a module or host field.
- Read the JSON part with `jq -R 'fromjson? | select(.module=="…")'`
  (`-R` + `fromjson?` skips the plain lines).
- **Expression-failure WARN dedup (§5.6 review bound)**: modules fail
  XPath/JSON expressions by design (swallowed, FMD2 Eval semantics).
  Each `(module, expression-template)` pair emits AT MOST ONE WARN per
  run (`event: "expression_failure"`); repeats only raise the
  suppressed counter (`fmd_log_expression_suppressed_total`). The dedup
  set is process-wide — it survives engine/worker recycling. Expect a
  healthy deployment to log few distinct expression WARNs per run; a
  growing `warns` counter after a pin bump is the §15 regression signal.

## Backup / restore (§9)

The data dir IS the backup: a cold copy of `<dataDir>` restores on the
same host, on another host, or at a different path (process mode →
Docker, a new mount, `/app/data` → `/srv/fmd/data`). Library paths are
stored relative to `<dataDir>/library`, so a copy booted anywhere serves
every file, rescans clean and keeps every series in its own folder (the
rehearsed path: `server/test/runtime/portable-data-dir.test.ts`).

### What is in the data dir

| Path | What | Lose it and… |
|---|---|---|
| `app.db` (+ `-wal`/`-shm` while running) | job queue, library ledger, downloaded-chapters ledger, favorites, inbox, module accounts (sealed), every setting saved from the UI (API token, proxy, webhook, module settings, retention, output defaults), and the pending `job.failed` and `failure.digest` webhook alerts (app_settings `headless.jobFailedWindows` and `webhook.failureDigestWindows`: each site's still-open 15-minute failure window). A restored or restarted copy re-arms each pending alert for the rest of its window, or sends it at once if the window already closed — at most once: the stored window is cleared before the send, so a crash during delivery loses that alert rather than repeating it (to the webhook configured in that copy); and the webhook deliveries held while the proxy is down (app_settings `webhook.parked`: at most 100 events, each kept 24 h, redelivered at most once after a restart — same rule: an event leaves the row before its attempt). The proxy passwords (global and per site), the per-site cookie strings and the webhook signing secret are sealed (AES-256-GCM `enc1.` values) with `FMD_WEB_SECRET`, or with `secret.key` when it is unset | everything above is gone — this is the file that matters |
| `secret.key` (0600) | only when `FMD_WEB_SECRET` is unset: the random key that seals the settings secrets above. Created the first time a secret is saved (or a pre-0.7 plaintext one is sealed at boot) | the sealed settings secrets are unreadable: the boot logs `settings_secret_unreadable` per row, the app runs without them (`passState` / `secretState` = `sealed-unreadable`, Settings says so). Saves that keep the stored secret keep the sealed value, so putting the key back brings them back; a new value or an explicit clear replaces it. Back it up WITH `app.db`. It protects a leaked `app.db` alone, not a leaked data dir — set `FMD_WEB_SECRET` to keep the key out of the data dir |
| `library/` | the packed chapters (what Komga/Kavita scan) | the files themselves |
| `lua/` + `sync-state.json` | the synced module tree and the pin it came from | the next boot re-syncs modules (network only); without `sync-state.json` it re-syncs even if `lua/` is there |
| `bootstrap-state.json` | the D20 first-run marker: `pending` while the first bootstrap of an empty data dir runs, `complete` once it finished (`"adopted": true` when a pre-0.6.0 dir was recorded as bootstrapped) | fail-safe: a dir without the marker but WITH modules, `sync-state.json` or catalogs counts as bootstrapped and is re-adopted on the next boot (nothing is installed). Only an interrupted first run loses its retry of the starter catalogs — install those from Settings → Sites |
| `health-episodes.json` | the open `health.degraded` webhook episodes (story 72): written atomically when an episode opens or closes, `[]` when none is open. Kept OUT of `app.db` on purpose, because the database can be what failed: a restart inside an episode sends no second `health.degraded`, and the first boot that reads the favorites again (or runs a scheduled check) sends its one `health.recovered`, even when `app.db` was unwritable during the outage | a restored or deleted file only changes those webhooks: an open episode in it is closed (one `health.recovered`) once checks run; without the file, an ongoing outage is announced again after 3 failed passes |
| `catalogs/` + `fts/` | installed catalog dbs + receipts, their search sidecars | gone until you reinstall them: only an EMPTY data dir's first run installs catalogs by itself (story 43). On any other boot a configured catalog with neither receipt nor db is logged as `… optional starter catalog(s) not installed on this data dir … not an error …` and stays missing — reinstall with Settings → Sites **Install catalog** or `POST /api/sync/catalog/<ID>`. A configured catalog whose receipt or db is still on disk but fails verification is repaired by the bootstrap. A lost `fts/` sidecar is rebuilt from its catalog db |
| `covers/` | cover image cache | refetched on demand |
| `downloads/`, `staging/`, `sync/`, `tmp/` | in-flight chapter work dirs, finalize stages, sync batch state (`sync/catalog-batch.json`), scratch | an interrupted chapter starts over; nothing else |
| `.sync-*/`, `.lua.previous-*/` | a module sync's staging dir and the previous tree kept during the swap (transient) | nothing: swept at boot (a `lua/` lost mid-swap is restored from the backup first); do not back them up |

NOT in the data dir — carry these yourself: the environment
(`FMD_WEB_SECRET`, an env-pinned `FMD_WEB_API_TOKEN`,
`FMD_HTTP_ALLOW_HOSTS`, `FMD2_LUA_SHA`, every other variable in the README
table), the compose file / reverse-proxy config, and the optional
browser sidecar (FlareSolverr — stateless, recreated from compose).
`FMD_WEB_SECRET` seals the module accounts stored in `app.db`: restore
with a different secret and those accounts must be re-entered. When it is
set it also seals the settings secrets (proxy passwords, site cookies,
webhook secret) and OVERRIDES `secret.key`; values that a `secret.key`
sealed before the variable was set are re-sealed under it at the next boot
(keep the key file until then). Restore without the key that sealed them
(a different `FMD_WEB_SECRET`, or no `secret.key` when the variable is
unset) and the app boots without those settings secrets: it logs
`settings_secret_unreadable`, reports them as `sealed-unreadable`, and keeps
the sealed values through ordinary saves — restore the right key to get
them back, or enter new values (a new value or a clear replaces them; a
new webhook URL or proxy host/user drops them, as it always has).

**Backups taken BEFORE the upgrade to 0.7 still hold these secrets in
plaintext** (inside `app.db`, and in freed pages or the WAL of a live
copy). The first 0.7 boot seals them and scrubs the old bytes from the
live `app.db` (secure_delete, `VACUUM`, WAL truncate — one extra boot step
on a large db), but it cannot reach copies you already made: delete or
re-encrypt those, or rotate the proxy password and webhook secret.

### Cold copy (recommended)

```sh
docker compose stop app          # blocks until the container has EXITED
# process mode: kill -TERM <pid>, then wait until the pid is gone
# (`while kill -0 <pid> 2>/dev/null; do sleep 1; done`)
cp -a /app/data /backups/fmd-2026-11-14   # the WHOLE dir
docker compose start app
```

`/app/data` is the path INSIDE the container. With the bundled
`docker/compose.yml` the data dir is the named volume `fmd-web_app-data`
(project `fmd-web`, volume `app-data`), which has no host path to `cp`
from: copy it out through a throwaway container while the app is stopped
(a bind mount: copy the host directory instead):

```sh
docker compose stop app
docker run --rm -v fmd-web_app-data:/app/data:ro -v /backups:/backups alpine \
  cp -a /app/data /backups/fmd-2026-11-14
docker compose start app
# restore: the same in reverse, into an EMPTY volume, app stopped
#   docker run --rm -v /backups/fmd-2026-11-14:/from:ro -v fmd-web_app-data:/app/data alpine \
#     sh -c 'cp -a /from/. /app/data/'
```

- Copy only after the process has EXITED. A stop that has not finished
  yet, or a process that is still running, leaves `app.db` as a small
  shell with every write sitting in `app.db-wal`. Measured: 4096 B
  `app.db` + 404 KB `app.db-wal`, and `app.db` copied on its own had no
  tables at all. After a confirmed exit the WAL was checkpointed away
  (131072 B `app.db`, no `-wal`).
- Copy the whole directory with `cp -a`, never `app.db` on its own. If
  `app.db-wal`/`app.db-shm` exist after the exit (a SIGKILL, a crash),
  they are part of the database and must travel WITH `app.db`. SQLite
  replays them at the next open.
- Copy with `cp -a` or `rsync -a` (or `tar`, which keeps mtimes to the
  second). They keep sizes AND modification times, and the path
  conversion below proves each relocated file by its recorded size and
  mtime (± 5 s). A copy that resets mtimes (`cp -r`, `rsync -r` without
  `-t`, most drag-and-drop/file-manager copies, a re-compressing
  archive) leaves those rows unconverted. Nothing is lost, but they
  show up like a skipped Restore step 2: 403 on download, and the rescan
  reports them as `outsideRoot` with the copied files as `orphans`.
  Recovery: stop the app, re-copy the data dir from the source (or the
  backup) with `cp -a`/`rsync -a`, and boot again. The rows are still
  unconverted, so the next boot proves and converts them. If the source
  is gone, the files can't be proven. They stay listed as
  outsideRoot/orphans; nothing is re-pointed by guess. The copied files
  stay in the library folder, so Komga/Kavita still see them. To clean
  fmd-web's view, delete those entries in the Library. With the old file
  gone, only the entry is removed and no file is touched. A rescan then
  lists the copied files as orphans.

### Restore (same path or a new one)

1. Stop the app and wait for it to exit (keep or replace the volume /
   bind mount).
2. **Same host, new path: move the ORIGINAL data dir out of the way
   first** — stop the app that used it, then rename it
   (`mv /app/data /app/data.old`) or unmount it, BEFORE the first boot
   of the copy. Why: a v0.5 db records absolute paths of the original;
   the copy's first boot converts a row only when that original path is
   GONE and the same file sits in the copy. While the original is still
   there, every row keeps pointing at it — the copy answers 403 for those
   files, the rescan reports them `outsideRoot`/`orphans`, and deletes
   refuse (`outside_library_root`; nothing outside the copy's own
   library is ever touched). Once the original is moved away, the next
   boot converts them. A restore to another host, or onto the same path,
   needs nothing here.
3. Put the copy where the new data dir lives — overwrite or a fresh
   path: `cp -a /backups/fmd-2026-11-14 /srv/fmd/data`, then point
   `FMD_WEB_DATA_DIR` (or the volume) at it. Restore the environment
   (above) with it.
4. Start and poll `/readyz` — 200 proves app db opens, catalogs
   attachable, lua tree present. The boot log line
   `library_path_migration` (when present) reports `converted=…` and
   `unconfirmed=…`; `unconfirmed > 0` after a same-host restore means
   step 2 was skipped.
5. Library → Rescan: expect nothing missing and no orphans. Files are
   re-anchored on the new root, new chapters of an existing series land
   in its existing folder, and Downloads → Delete job + data still
   removes the files of jobs that finished before the move.
6. If `/readyz` names a specific catalog file, re-sync just that
   catalog (`POST /api/sync/catalog/<ID>`) instead of a full restore.

### Upgrading a v0.5 data dir — ONE-WAY; keep a pre-upgrade copy

v0.5 recorded absolute library paths. The first boot of this version
converts them to root-relative paths. **v0.5 cannot read the converted
rows.** Booted on a converted dir, v0.5 answers 404 for every library
file and its rescan reports every file as an orphan. So:

1. Stop v0.5 and wait for it to exit, then take a cold copy:
   `cp -a /app/data /backups/fmd-pre-upgrade`. **This copy is your
   rollback.**
2. Upgrade (same path, or restore the copy to a new path as above) and
   boot. The log event `library_path_migration` reports `converted=…`,
   plus `relocatedFrom=…` when the copy moved.
3. Rollback: stop the new version, wait for it to exit, put
   `/backups/fmd-pre-upgrade` back AT THE PATH v0.5 RAN AT (v0.5 is
   path-bound), and start v0.5. Everything the new version did after
   the upgrade (new chapters, new favorites) is not in that copy.

What converts (nothing on disk is ever moved or renamed):
- A row under the current library root always converts.
- A row from a previous location converts only when the disk proves the
  move for THAT row: the recorded path is gone, and a file with the
  recorded size and mtime (± 5 s — `cp -a` and tar keep it) sits at the
  same place under the new root. Rows are judged one by one, so a dir
  that already moved more than once (rows naming several earlier roots)
  converts fully. The log line reports `relocatedFrom=…`.
- A row proven at two places at once (nested candidate roots) is
  ambiguous (`ambiguous=…` in the log) and does not convert.
- Every other row keeps its absolute path, and the rescan reports it as
  `outsideRoot` (or missing) — a decision for you, never a guess. This
  covers a saveTo that once escaped to `/mnt/nas/library/…`, a copy whose
  original still exists (see Restore step 2), and a file whose size or
  mtime changed. Deletes never follow such a row: every delete (Library
  → delete, Downloads → Delete job + data) is realpath-clamped to the
  CURRENT library root and refuses (`403 path_outside_library_root` /
  `dataNotDeletedReason: outside_library_root`) while a file exists at
  the recorded path. If nothing is there any more, the delete removes
  only the entry and touches no file.
- A row left unconverted because the original still existed converts at
  a later boot, once the original is gone.
- The last rescan report (the Library "orphans" chip) is a snapshot from
  before the move until the next rescan.

### Live backup (server running)

SQLite online backup for every `*.db` + plain copy for the rest; the
backup API folds WAL state into the snapshot, so it is consistent while
the queue writes:

```sh
B=/backups/2026-11-14; mkdir -p "$B"
sqlite3 /app/data/app.db ".backup '$B/app.db'"
for d in catalogs lua sync-state.json bootstrap-state.json secret.key health-episodes.json library fts covers; do
  if [ -e "/app/data/$d" ]; then cp -a "/app/data/$d" "$B/"; fi   # fts/ etc. may not exist yet
done
# Here (live) NEVER copy -wal/-journal/-shm sidecars — a live sidecar is
# a torn read; the .backup snapshot already contains their content.
```

The runtime image ships no `sqlite3` CLI, so `docker exec … sqlite3`
fails; under Docker take the cold copy above, or run the same recipe in
a throwaway container on the app's volume (`docker run --rm
--volumes-from <app container> -v /backups:/backups alpine sh -c 'apk
add --no-cache sqlite && …'`, the commands above unchanged).

(For contributors: the same online backup plus the `/readyz` checks
as restore validation exist as library functions,
`server/src/observability/backup.ts`, exercised by
`server/test/observability/backup-restore.test.ts`; there is no CLI
for them — the commands above are the operator procedure.)

## Release (tag push)

### Release prep (one PR, before the tag)

Changes arrive as fragments in `changes/unreleased/` (`CONTRIBUTING.md`),
not as `CHANGELOG.md` edits. Only two kinds of PR may change
`CHANGELOG.md`: release prep and release-candidate assembly (next
subsection). The `changelog` workflow (`scripts/changelog/gate.ts`)
checks each one by re-running the assembler on the PR's merge base. The
result must match the PR's `CHANGELOG.md` byte for byte.

1. Branch from the latest `main`.
2. Bump the root and every workspace `package.json` `version` to
   `X.Y.Z`, then run `npm run api:snapshot` and
   `npm run gen:api -w @fmd/web`. `X.Y.Z` must be the next patch, minor
   or major after the newest stable tag, and must not be tagged yet.
3. Optional: write the release summary paragraph directly under
   `## [Unreleased]` in `CHANGELOG.md`. Assembly turns it into the
   section's preamble. This is the only free text the gate accepts.
4. Run `npm run changelog:assemble -- --version X.Y.Z --date YYYY-MM-DD`.
   - It moves every fragment into a new `## [X.Y.Z] — YYYY-MM-DD` section
     below an empty `## [Unreleased]`.
   - Entries are grouped as Added, Changed, Fixed, Security, Known issues,
     and sorted by file name inside a group.
   - It deletes the fragments. Running it again changes nothing.
   - It refuses an unknown fragment `type`, a release with no fragments
     and no summary, and fragments left over for a version that already
     has a section.
5. Check the result.
   - `npm run changelog:assemble -- --check --version X.Y.Z --date
     YYYY-MM-DD` exits 0 only when no fragment is left and the section
     exists.
   - `node_modules/.bin/tsx scripts/release/notes.ts vX.Y.Z` prints the
     Release body.
   - `node scripts/release/version-check.ts vX.Y.Z` runs the preflight.
6. Open the PR. Besides `CHANGELOG.md` and the deleted fragments, it may
   change only product files from step 2 (the `package.json` files,
   `package-lock.json`, `server/src/api/openapi.snapshot.json`,
   `web/src/api/openapi.d.ts`) and any docs (`docs/RELEASE-NOTES.md`).
   A code fix goes in its own PR with a fragment. If `main` gains a
   fragment before this PR merges, rebase and run step 4 again; the gate
   names the missing fragment. After the PR merges, tag the merge commit.

A version change that fails any of these checks fails the gate. So does
an accidental bump, or a bump that also hand-edits `CHANGELOG.md`.

### Release candidates (fixes after `vX.Y.Z-rcN`)

An rc tag shares `package.json` `X.Y.Z` with the final release
(`scripts/release/version-check.ts`), so a fix after rc1 involves no
version bump.

1. Fix PRs add fragments as usual.
2. Before the next rc tag or the final tag, one PR runs
   `npm run changelog:assemble -- --into X.Y.Z`. Add `--date YYYY-MM-DD`
   to re-date the header.
   - Each fragment is added at the end of its type's group in the existing
     dated `[X.Y.Z]` section. A missing group is created in the fixed
     order.
   - The fragments are deleted. Running it again changes nothing.
3. The gate accepts this PR only under all of these conditions:
   - an rc tag `vX.Y.Z-…` exists and `vX.Y.Z` does not;
   - every fragment is consumed;
   - `CHANGELOG.md` is exactly the `--into` result.
4. Check the PR with `npm run changelog:assemble -- --check --into X.Y.Z`.

### Merge gate: the orchestrator enforces CI

`main` has no branch protection; that is a repository setting, outside
this repository's code. A red `changelog fragments` check, or any red
CI check, therefore does not block GitHub's merge button. The
orchestrator's merge gate is what enforces CI. It merges a PR only when
every check on its final head is green, including `changelog`, `gates`
and `docker`.

### The release workflow

Releases are tag pushes: pushing `v*` (e.g. `v0.7.0`) triggers
`.github/workflows/release.yml` — a seconds-long preflight checks the
tag against `package.json` and CHANGELOG.md
(`scripts/release/version-check.ts`), the full gate battery (`scripts/ci.sh`)
re-runs at the tagged commit, then the image (digest-pinned base,
`docker/Dockerfile`) is built and pushed to
`ghcr.io/lenaxia/fmd-web` (tags: exact + `vX.Y` + `latest` when
newest stable; prereleases never roll `latest`), an SBOM is attached,
and the GitHub Release is created from the tag with that version's
CHANGELOG section as the body (`sbom.json` asset). A release candidate
`vX.Y.Z-rcN` is cut on a commit whose `package.json` is already `X.Y.Z`;
it publishes the exact image tag only, as a GitHub prerelease with the
`[X.Y.Z]` CHANGELOG section as its body. Its image label reads
`X.Y.Z-rcN` and `/healthz` reads `X.Y.Z`. To check a tag before pushing
it: `node scripts/release/version-check.ts vX.Y.Z-rcN`. Red gates publish
nothing. `workflow_dispatch` re-runs an existing tag. It checks out the
tag and runs the workflow file of the branch it was dispatched from, so
a tag cut before `scripts/release/version-check.ts` existed (v0.4.x,
v0.5.0-rc1) fails at the preflight step (`Cannot find module …
version-check.ts`) and publishes nothing. To re-release a v0.4.x tag,
dispatch the tag's own workflow file (`gh workflow run release.yml
--ref v0.4.4 -f tag=v0.4.4`). That does not work for v0.5.0-rc1: its own
Dockerfile check refuses `0.5.0-rc1 != 0.5.0` (run 52269399575), so the
only path there is a new tag. The image
job refuses an empty `FMD_WEB_VERSION` / `FMD_WEB_REVISION` build arg
before the build (the Dockerfile alone would label it `local`). Installing /
upgrading a deployment = repull + recreate the container (see the
README install section); the data volume is release-agnostic.

The same battery also gates every pull request into main and every
push to main (`.github/workflows/ci.yml`; both workflows call
`.github/workflows/gates.yml`). PR runs use `scripts/ci.sh
--keep-going`: every gate runs, and the job summary has a PASS/FAIL
table.

Known CI flake (mitigated in story 40): on Node 24 x64, a process that
runs wasmoon could abort with either `Check failed: jit_page.has_value()`
or `[mutex.cc : 1990] RAW: Check … failed: Lock: Mutex corrupt: waiting
writer with no waiters`. In the test gate, vitest then reports
`ERR_IPC_CHANNEL_CLOSED`, and no test assertion fails (upstream
nodejs/node#67556, open).

Census for 2026-12-28: 5 of 73 completed gates jobs (about 1 in 15). All
five ran Node 24.23.0 in the pinned node:24-bookworm image, used the
forks pool one file at a time, and died in
`server/test/engine/e2e/module-cookies.e2e.test.ts`. That file opens 7
wasmoon factories and disposes them in quick succession.

| run | job | signature | stack path |
|---|---|---|---|
| 52203198966 | 161429545489 | jit_page | B |
| 52309903017 | 161777600326 | jit_page | A |
| 52314802150 | 161794187421 | jit_page | A |
| 52322162464 | 161824282866 | Mutex corrupt | C |
| 52324404605 | 161827046524 | jit_page | B |

All three stack paths are one V8 bug, symbolized against the official
v24.23.0 linux-x64 binary. They share the same entry:
`Runtime_TierUpWasmToJSWrapper` → `~WasmCodeRefScope` →
`WasmCode::DecrementRefCount` → `WasmEngine::FreeDeadCode` →
`WasmEngine::FreeDeadCodeLocked`. From there:

- A: → `NativeModule::FreeCode` → `WasmCodeAllocator::FreeCode` →
  `ThreadIsolation::UnregisterWasmAllocation` → CHECK `jit_page`.
- B: → `WasmImportWrapperCache::Free` → `WasmCodeAllocator::FreeCode` →
  `ThreadIsolation::UnregisterWasmAllocation` → CHECK `jit_page`.
- C: → `NativeModule::FreeCode` → `RecursiveMutex::Lock` → abseil
  `Mutex corrupt`. The mutex word holds ASCII garbage, so the
  NativeModule was already freed.

The likely cause is a lifetime race between NativeModule teardown and
dead-code freeing. Wrapper tier-up is the trigger, because its
`WasmCodeRefScope` is the scope that drops the last reference and flushes
dead code.

Mitigation: `--wasm-wrapper-tiering-budget=2147483647`. V8 counts calls
per import per instance and tiers a wrapper up only when the budget runs
out, so 2^31−1 effectively means never. Wasm→JS import wrappers stay on
the generic wrapper, and so do JS→wasm export wrappers, which use the
same budget. `Runtime_TierUpWasmToJSWrapper` therefore never runs.
Measured on amd64 CI (the pinned gate container) by running
module-cookies.e2e repeatedly. Runs 52337518355 and 52342794221 did 300
runs per flag set:

- no flag: 8 crashes in 600 runs (7 jit_page, 1 mutex);
- `--experimental-wasm-type-reflection`: 5 in 300;
- `--no-memory-protection-keys`: 8 in 300 (5 jit_page, 3 mutex);
- `--no-wasm-code-gc`: 0 in 300 (also works, but it turns off freeing of
  wasm code, which is a wider change);
- the wrapper budget: 0 in 600 (300 of them through the committed
  `vitest.config.ts`).

Fisher exact test, one-sided, for 8/600 against 0/600: with 8 crashes in
1200 runs, the chance that all 8 fall in the no-flag group is
C(600,8)·C(600,0)/C(1200,8) = ∏_{i=0..7} (600−i)/(1200−i) ≈ 0.0038
(two-sided 0.0076). Pooling every non-mitigating run, 21/1500 against
0/600, gives p ≈ 0.0008. The 95% upper bound on the per-run rate with
the flag is 0.5%, against a baseline of 1.3%. The statistics show the
reduction. The claim that the crash is eliminated rests on the
mechanism: all 5 CI occurrences and all 21 repro crashes enter through
the runtime function the flag removes.

Cost: about 10% on the wasm↔JS call boundary, measured with a wasmoon
microbenchmark (PR #21 review). Lua→JS, 300k calls: 1.33 s → 1.46 s. JS→Lua `doString`:
+8%. Pure Lua: 0%. Factory create/dispose: no change. Module calls are
network-bound, so the cost does not show in practice
(module-cookies.e2e runs in the same time, and the test gate time is
unchanged).

Node 24.20 to 24.24 all ship the same V8 (13.6.233.17), so a patch bump
does not help. Isolating the file or using fewer workers does not help
either: the suite already runs one file per fresh fork, serially, and the
crash happens inside a single process. If the signature still shows up,
re-run the job once and report the run. Exit criterion: drop the flag,
in BOTH places (`vitest.config.ts` and `server/src/runtime/v8-flags.ts`),
only when a Node 24 release with a V8 fix for #67556 lands.

### V8 wasm flag — production setting (story 40)

The production server runs the same pattern as the crashing test: a
fresh LuaFactory, meaning a wasm compile and instantiate, for each
download chapter, directory walk, module-info, account-session, module
sync and staged validation, disposed afterwards. A busy server could
abort on the order of daily to weekly. The process then dies with
SIGABRT (no drain, no report), and with `restart: unless-stopped` it
restarts in the middle of downloads.

So the server applies the same flag:

- How: `NODE_OPTIONS` rejects it (`--wasm-wrapper-tiering-budget=… is
  not allowed in NODE_OPTIONS`, exit 9). Instead, `server/src/runtime/v8-flags.ts`
  calls `v8.setFlagsFromString('--wasm-wrapper-tiering-budget=2147483647')`,
  and it is the FIRST import of `server/src/runtime-entry.ts`, before
  anything compiles wasm. V8 reads the budget each time an import is
  created, so the runtime setting takes effect. Flags are process-global,
  so engine worker threads get it too.
- Why this route: every launcher runs the same entry, so one code site
  covers them all. That includes the image `CMD`, compose (no `command:`
  override), `docker run`, the process twin in `scripts/e2e.sh`, the
  README and USER-GUIDE `node server/dist/src/runtime-entry.js`, and any
  operator wrapper. Putting the flag in argv would need every launcher
  to repeat it and stay in step.
- Boot log: `fmd: v8: wasm-wrapper-tiering-budget=2147483647 (nodejs/node#67556 mitigation)`.
  `scripts/e2e.sh` fails when this line is missing from the server log,
  both for the process twin in PR CI and for the compose image.
- Proof: `server/test/runtime/v8-flags.test.ts` boots the built entry
  with a probe. After 5000 wasm→JS calls, V8's
  `%CountUnoptimizedWasmToJSWrapper` still reports the import wrapper as
  generic, on the main thread and in a worker thread. A control run
  without the entry shows the probe does see tier-up.
- The weekly site-liveness harness (`server/tools/sitecheck/run.ts`) and
  its per-site listing child (`list-child.ts`) boot the same engine in
  their own processes, so both import `v8-flags.ts` first (story 70).
  `server/test/tools/sitecheck/isolation.test.ts` proves it with the same
  probe.
- Not covered: `server/src/main.ts`'s standalone mode (no engine, no
  wasm) and the short-lived CLI tools. Neither runs the long-lived engine.
- Exit criterion: the same as for CI (above).

### Weekly site-liveness run (story 70)

`.github/workflows/site-liveness.yml` runs every Monday at 06:00 UTC and
can be dispatched by hand. For each enabled site it samples the first
directory page, then tries up to 3 random series through the real
download pipeline. Results go to `server/tools/sitecheck/liveness.json`
(per-site counters) and `liveness.report.json` (this run). They are
committed back on `main` only and are uploaded as an artifact on every run.

How the run is bounded:

- Each site's directory sample runs in its own process, capped at 120 s
  (`--listing-timeout-ms`) and a 1 GB heap. A module that hangs, loops or
  exhausts memory there becomes that site's `skipped` week, with the
  reason, and the run goes on. This is what killed the scheduled runs
  before story 70: MangaDex's `GetNameAndLink` ignores the page index and
  walks the whole catalog (one page every 4 s; over 1.4 GB of memory after
  4 min in a local run), so on 2026-12-28 (run 52327837500) it blocked the
  harness for 33 min and the process died with `JavaScript heap out of
  memory` (exit 134).
- No new series attempt starts once a site has used 10 min
  (`--site-budget-minutes`). No new site starts after 240 min
  (`--budget-minutes`); those sites are reported as `not-run`.
- The state files are rewritten after every site, so a run that ends
  early still commits what it checked. With `--report-on-fatalerror`, a
  fatal V8 error leaves a node report in the `site-liveness-<run id>`
  artifact.

A red site is an upstream or module problem to triage from the report. It
is not a failed run: the job fails only when the harness itself fails.

## Pin bump (D9) — a deployment act, never automatic

The FMD2 lua/ pin (`FMD2_LUA_SHA`, default in
`server/src/sync/modules/config.ts`) is the commit the corpus, Init-pass
goldens and pass rates were captured against. `FMD_SYNC_AUTO_BUMP` is
REFUSED at config load by design.

Procedure:

1. Pick the candidate commit; set `FMD2_LUA_SHA=<sha>` on a staging
   deployment (or `FMD2_REPO` for a fork).
2. Generate the module diff report: the syncer diffs the previous
   pin's Init inventory by module ID and reports added/removed/changed
   (ID is the stable join key; entries sorted by ID) — the report is in
   the sync outcome and log lines; keep it verbatim in the bump PR.
3. CI smoke on the candidate pin: run the local gate against the
   candidate tree (`FMD_LUA_DIR=<candidate tree> npm run ci`) — the
   Init sweep re-registers, corpus replay and per-module pass rates
   re-run offline, and §15 deltas surface as the known-broken list
   diff. A pass-rate drop or a new known-broken module = stop and
   review the upstream commit.
4. Land the PR (pin + diff report), redeploy; the runtime syncs only
   the new pin (SHA-gated: unchanged trees skip the sweep). At boot the
   bootstrap compares the installed tree's recorded sha
   (`data/sync-state.json`) with `FMD2_LUA_SHA` and runs module sync on a
   mismatch (log: `bootstrap: module pin changed (installed … → configured
   …)`). If that sync is refused (fetch failure, staged Init-pass
   validation / over-threshold) the installed tree is KEPT and the
   instance boots on it with a `WARNING — module sync to the configured
   pin failed` line; fix the cause and restart, or `POST /api/sync/modules`.

## Browser sidecar profile (§5.11, D2)

Modules flagged `requires_browser` (e.g. the ≤76 Madara-family sites
using `run_html_load`) plus `fmd.subprocess` consumers and
`webdriver.bypass` sites need FlareSolverr (bundled headless Chromium).
Opt in — set the sidecar URL AND start the profile:

```sh
FMD_WEB_BROWSER_SIDECAR_URL=http://flaresolverr:8191 \
  docker compose --profile browser up -d
# verify: docker compose exec flaresolverr python3 -c "import urllib.request;print(urllib.request.urlopen('http://127.0.0.1:8191/health').read())"   → {"status":"ok"}
```

- The compose default for `FMD_WEB_BROWSER_SIDECAR_URL` is EMPTY, so a
  plain `up` runs without the sidecar and the §5.10 known-broken
  capability flags STAND. The flags flip only when the URL is set
  (config-driven: `/api/modules` drops `fmd.subprocess`,
  `madara.run_html_load`, `webdriver.bypass` from `known_broken_flags`;
  the `requires_*` booleans stay truthful). The flip state is visible in
  Settings → Proxy as the "browser sidecar: enabled/off" badge, and the
  per-module "needs browser" badges stay listed regardless.
- Adapter budgets (enforced by the BypassExecutor sidecar adapter):
  max 2 concurrent sidecar executions (queued), 60 s per call, and a
  health gate — `/health` is polled (5 s TTL) and a dead sidecar makes
  `fmd.subprocess.RunCommandHide` return false instead of silently
  degrading a module run.
- The subprocess stub (`fmd.subprocess`) routes `RunCommandHide` to the
  adapter only while the profile is enabled; without it the denied stub
  returns nil (§5.7 contract row).
- FlareSolverr's port is NOT published on the host: it is an
  unauthenticated fetch-anything browser API, reachable only on the
  compose network (`http://flaresolverr:8191`). Do not add a `ports:`
  mapping; if you must reach it from the host, use
  `docker compose exec` as above.
- Proxy: the module's effective proxy (module override, else global)
  is forwarded on every solve as FlareSolverr's `request.get` `proxy`
  parameter (`http://`, `socks4://`, `socks5://`). It is resolved and
  dialed FROM the flaresolverr container, so `127.0.0.1` there means the
  sidecar's own loopback — use a compose service name or a routable
  address. FlareSolverr's `request.get` cannot authenticate to a proxy:
  with proxy credentials configured, sidecar solves are REFUSED (fail
  closed) rather than sent without the proxy.
- Outbound policy: every URL handed to the sidecar is checked BEFORE it
  is sent (`FMD_HTTP_ALLOW_HOSTS`, http/https only, private/link-local
  IP literals refused, and the name is resolved here with EVERY address
  range-checked — a host, IP or CIDR named exactly in the list may be
  private, `*` never admits one). This path is stricter than module
  HTTP, with or without a proxy (Chromium sends `localhost` names and
  loopback literals direct even when it has a proxy):
  - `localhost`, `*.localhost` and any name or literal that is or
    resolves to a loopback address are always refused, even if listed:
    there they would be the sidecar's own loopback (its API,
    chromedriver);
  - a bare single-label name (`app`, `db`, `flaresolverr` — compose
    service names the sidecar resolves on the compose network even when
    the app's resolver does not) is refused unless it is named exactly
    in `FMD_HTTP_ALLOW_HOSTS`; `*` never admits one;
  - with a proxy on the solve the name is still resolved by the app and
    checked; only a name the app cannot resolve is left to the proxy
    (the price is a local DNS query for the target name).
  A refused solve makes `RunCommandHide` return false with the
  `outbound refused: …` reason; the sidecar sees nothing.
- What fmd-web does NOT check on this path: FlareSolverr resolves the
  name again with its own resolver, and Chromium follows redirects,
  meta refreshes and sub-resource loads on its own. A site can answer
  with a 302 to `http://192.168.1.1/` or `http://169.254.169.254/`, and
  the browser follows it. A container on a Docker bridge network can
  reach everything the host routes (NAT): the host's LAN, other hosts
  and, on a cloud VM, the instance metadata service. If that matters
  for your host, contain the sidecar at the network layer:
  - run the `browser` profile only while you need it
    (`docker compose --profile browser up -d flaresolverr`, then
    `docker compose stop flaresolverr`);
  - or give the sidecar a proxy as its only exit (set a module/global
    proxy; with the sidecar on an `internal: true` network shared only
    with the app and the proxy container, it has no direct route out);
  - or drop its private-range traffic on the host with a firewall.
    **Example only, not a supported feature:** fmd-web does not install,
    test or maintain these rules. Adapt them to your firewall (hosts
    managed by firewalld, ufw or native nftables need the equivalent
    there) and test them before you rely on them.

    Assumptions:
    - Docker's iptables integration is on (the default), so the
      `DOCKER-USER` chain exists. Run the commands as root on the
      Docker host. They do not survive a reboot: persist them with your
      distribution's tool (`netfilter-persistent save`,
      `iptables-save > /etc/iptables/rules.v4`, …).
    - `SRC` is the sidecar ONLY. Either pin its address (a compose
      network with an `ipam` subnet and `ipv4_address` on the
      flaresolverr service) or give it a network of its own shared only
      with `app`, and use that network's subnet. If you use the default
      compose network's subnet instead, the rules also cut every other
      container on it (including `app`) off from LAN sites.
    - `BRIDGE` is that network's Linux bridge (`br-<network id prefix>`).
      Find it with `docker network inspect <project>_<network> -f
      '{{.Id}}'` and `ip -br link | grep br-`.
    - `DNS` is the upstream resolver Docker's embedded DNS forwards to.
      Inside the container the resolver is 127.0.0.11 and never leaves
      the container, but Docker forwards the query from the container's
      network namespace to the host's upstream resolvers, so that path
      crosses these rules. Take the addresses from the host's
      `/etc/resolv.conf` (with systemd-resolved: `resolvectl status`,
      not 127.0.0.53). On cloud VMs it is often link-local, for example
      AWS `169.254.169.253` or GCP `169.254.169.254`. Without this
      exception every container on the network loses name resolution.
    - `PROXY` is set only if the sidecar's proxy (a module or global
      proxy, as `address:port`) runs on your LAN or on the Docker host itself,
      for example Privoxy at `192.168.1.10:8118`. These rules drop that
      path too, and every solve then fails closed (no direct fallback).
      Leave it empty for a public proxy or a proxy container on `NET`.

    ```sh
    SRC=172.30.0.10/32          # the sidecar (or its sidecar-only network's subnet)
    NET=172.30.0.0/24           # the compose network it shares with app
    BRIDGE=br-0123456789ab      # that network's bridge interface
    DNS="192.168.1.1"           # host upstream resolver(s); AWS: 169.254.169.253
    PROXY=""                    # LAN/host proxy as address:port, e.g. 192.168.1.10:8118; "" = none

    # 1) routed traffic (container -> LAN, other hosts, metadata): DOCKER-USER (FORWARD)
    iptables -N FMD-SIDECAR-FWD 2>/dev/null || iptables -F FMD-SIDECAR-FWD
    # replies to connections opened TO the network (LAN / Tailscale users) keep working
    iptables -A FMD-SIDECAR-FWD -m conntrack --ctstate RELATED,ESTABLISHED -j RETURN
    iptables -A FMD-SIDECAR-FWD -d "$NET" -j RETURN            # app <-> sidecar
    for r in $DNS; do                                           # DNS to the upstream resolver
      iptables -A FMD-SIDECAR-FWD -d "$r" -p udp --dport 53 -j RETURN
      iptables -A FMD-SIDECAR-FWD -d "$r" -p tcp --dport 53 -j RETURN
    done
    if [ -n "$PROXY" ]; then                                    # the sidecar's LAN proxy
      iptables -A FMD-SIDECAR-FWD -d "${PROXY%:*}" -p tcp --dport "${PROXY##*:}" -j RETURN
    fi
    for dst in 0.0.0.0/8 10.0.0.0/8 100.64.0.0/10 169.254.0.0/16 172.16.0.0/12 \
               192.0.0.0/24 192.168.0.0/16 198.18.0.0/15 224.0.0.0/4 240.0.0.0/4; do
      iptables -A FMD-SIDECAR-FWD -d "$dst" -j DROP
    done
    iptables -C DOCKER-USER -s "$SRC" -j FMD-SIDECAR-FWD 2>/dev/null \
      || iptables -I DOCKER-USER -s "$SRC" -j FMD-SIDECAR-FWD

    # 2) the Docker host itself (its LAN IP, the bridge gateway, published
    #    ports): this traffic is delivered locally, so it goes through INPUT,
    #    not DOCKER-USER, and step 1 does not stop it
    iptables -N FMD-SIDECAR-IN 2>/dev/null || iptables -F FMD-SIDECAR-IN
    iptables -A FMD-SIDECAR-IN -m conntrack --ctstate RELATED,ESTABLISHED -j RETURN
    # only if the upstream resolver runs ON the host (dnsmasq, a local unbound):
    # iptables -A FMD-SIDECAR-IN -p udp --dport 53 -j RETURN
    # iptables -A FMD-SIDECAR-IN -p tcp --dport 53 -j RETURN
    if [ -n "$PROXY" ]; then                                    # ...or a proxy ON the host
      iptables -A FMD-SIDECAR-IN -d "${PROXY%:*}" -p tcp --dport "${PROXY##*:}" -j RETURN
    fi
    iptables -A FMD-SIDECAR-IN -j DROP
    iptables -C INPUT -i "$BRIDGE" -s "$SRC" -j FMD-SIDECAR-IN 2>/dev/null \
      || iptables -I INPUT -i "$BRIDGE" -s "$SRC" -j FMD-SIDECAR-IN
    ```

    If Docker IPv6 is enabled for that network (`enable_ipv6`), repeat
    the rules with `ip6tables`. Use the sidecar's IPv6 address or
    subnet as `SRC6`, any IPv6 resolvers in `DNS6`, and the destinations
    below. The block is self-contained: it sets `BRIDGE` again, so it
    also works in a fresh shell. Two IPv6 differences:
    - IPv6 LAN hosts usually have global unicast (GUA) addresses from
      your ISP's prefix as well as ULA/link-local ones. The fixed ranges
      below do not cover a GUA LAN, so put your LAN's GUA prefix(es)
      (`ip -6 route` on a LAN host, for example `2001:db8:1234::/56`)
      in `LAN6`, or the LAN stays reachable over IPv6. If the router's
      IPv6 resolver has an address inside a `LAN6` prefix, list it in
      `DNS6` too: the DNS exceptions come before the `LAN6` drops, so
      name resolution keeps working.
    - Neighbour discovery (ICMPv6 neighbour/router solicitation and
      advertisement) to the host and gateway is never `ESTABLISHED`.
      Without the ICMPv6 exceptions the `INPUT` drop cuts the sidecar's
      IPv6 completely, and Chromium falls back to IPv4.

    ```sh
    SRC6=fd00:30::10/128; NET6=fd00:30::/64; DNS6=""   # the router's IPv6 resolver(s), ULA or GUA
    BRIDGE=br-0123456789ab      # the same bridge as in the IPv4 block
    LAN6=""                     # your LAN's GUA prefix(es), e.g. "2001:db8:1234::/56"
    PROXY6=""                   # LAN/host proxy as [addr]:port, e.g. [2001:db8:1234::10]:8118; "" = none
    ip6tables -N FMD-SIDECAR-FWD 2>/dev/null || ip6tables -F FMD-SIDECAR-FWD
    ip6tables -A FMD-SIDECAR-FWD -m conntrack --ctstate RELATED,ESTABLISHED -j RETURN
    ip6tables -A FMD-SIDECAR-FWD -d "$NET6" -j RETURN
    for r in $DNS6; do
      ip6tables -A FMD-SIDECAR-FWD -d "$r" -p udp --dport 53 -j RETURN
      ip6tables -A FMD-SIDECAR-FWD -d "$r" -p tcp --dport 53 -j RETURN
    done
    if [ -n "$PROXY6" ]; then
      p6="${PROXY6%:*}"; p6="${p6#[}"; p6="${p6%]}"
      ip6tables -A FMD-SIDECAR-FWD -d "$p6" -p tcp --dport "${PROXY6##*:}" -j RETURN
    fi
    for dst in fc00::/7 fe80::/10 fec0::/10 ff00::/8 ::ffff:0:0/96 ::/96 64:ff9b::/96 $LAN6; do
      ip6tables -A FMD-SIDECAR-FWD -d "$dst" -j DROP
    done
    ip6tables -C DOCKER-USER -s "$SRC6" -j FMD-SIDECAR-FWD 2>/dev/null \
      || ip6tables -I DOCKER-USER -s "$SRC6" -j FMD-SIDECAR-FWD
    ip6tables -N FMD-SIDECAR-IN 2>/dev/null || ip6tables -F FMD-SIDECAR-IN
    ip6tables -A FMD-SIDECAR-IN -m conntrack --ctstate RELATED,ESTABLISHED -j RETURN
    # only if the upstream resolver runs ON the host (dnsmasq, a local unbound):
    # ip6tables -A FMD-SIDECAR-IN -p udp --dport 53 -j RETURN
    # ip6tables -A FMD-SIDECAR-IN -p tcp --dport 53 -j RETURN
    for t in neighbour-solicitation neighbour-advertisement router-solicitation; do
      ip6tables -A FMD-SIDECAR-IN -p ipv6-icmp --icmpv6-type "$t" -j RETURN
    done
    if [ -n "$PROXY6" ]; then
      ip6tables -A FMD-SIDECAR-IN -d "$p6" -p tcp --dport "${PROXY6##*:}" -j RETURN
    fi
    ip6tables -A FMD-SIDECAR-IN -j DROP
    ip6tables -C INPUT -i "$BRIDGE" -s "$SRC6" -j FMD-SIDECAR-IN 2>/dev/null \
      || ip6tables -I INPUT -i "$BRIDGE" -s "$SRC6" -j FMD-SIDECAR-IN
    ```

    (The IPv6 `DOCKER-USER` chain exists only when the daemon manages
    ip6tables, which is the default since Docker 27. Otherwise insert
    the jumps into `FORWARD`.) Then check that the sidecar still solves
    a public challenge, and that a LAN address now times out from
    inside it:
    `docker compose exec flaresolverr python3 -c "import urllib.request; urllib.request.urlopen('http://192.168.1.1/', timeout=3)"`
- The flaresolverr image is digest-pinned (`docs/docker-pinning.md`);
  `scripts/compose-check.sh` validates the profile render (service
  present only with `--profile browser`, pin, healthcheck) on hosts
  with the docker CLI.

## API token (R4) — lifecycle, env pinning, the one auth mode

The scriptable API is authenticated by a SINGLE app-wide token
(Sonarr/Radarr model, docs/UX-PARITY.md R4): one 32-byte-hex value per
deployment, `Authorization: Bearer <token>` on every `/api` route and
the `/ws` upgrade (`?token=` query param for browser WS clients).
Never multiple tokens, lists, per-user or per-scope tokens — a future
need that sounds like "another token" is a regenerate of the one key.

The token is the app's ONLY credential (the optional-password mode —
`FMD_WEB_PASSWORD` + the cookie login — was REMOVED, owner decision
2026-11): the app performs no user authentication at all. Deployments
that want a human-facing gate front the app with their reverse proxy
(Authelia/Authentik/PocketID) — first-class, and the only user-auth
story there is.

### Lifecycle

1. **First-run generation** — when a deployment starts with no stored
   token and no env pin, one is generated UNCONDITIONALLY (32-byte
   hex), persisted in the app_settings store (`api.token`) and logged
   as `auth: api token generated on first run — copy it from Settings → API`.
   The API stays OPEN for the browser SPA — a token's existence never
   gates anything (out-of-box flows, incl. the e2e harness, are
   untouched in behavior; they simply also have a script key now).
2. **Settings → API** — the key is shown masked with a reveal toggle,
   a copy button and **Regenerate** behind a confirm dialog
   ("Revokes the current key immediately — update your scripts").
   The value only ever travels on `GET /api/settings/api-token`
   (readable by whoever can reach the app — exactly *arr's auth-None
   semantics; the REQUIRED reverse proxy decides who that is, see
   docs/REVERSE-PROXY.md).
3. **Regeneration / immediate revocation** — rotation replaces the ONE
   value in place; the old key stops authenticating its presenter on
   the very NEXT request (constant-time compare against the live
   value). Rotation is reachable unauthenticated like every other
   route (the app is open). It is audit-logged as a settings change
   (`{"event":"audit","setting":"api_token","action":"regenerate"}`)
   — the log never carries the token value. Scripts may rotate the key
   themselves (the endpoint accepts the current token).
4. **Env pinning (headless/compose)** — `FMD_WEB_API_TOKEN` (non-empty)
   OVERRIDES the stored value: **precedence env > settings**. The UI
   shows "Managed via environment" and hides Regenerate; the
   regenerate endpoint refuses with `409` (rotate the environment
   instead — the secret stays out of the settings store).

### The one auth mode: open + API key

- Every route serves unauthenticated (*arr auth-None semantics):
  plain GETs, state-changing routes and `/ws` alike — the browser SPA
  is login-free by design.
- The R4 token is ACCEPTED wherever presented (scripts use it as a
  Bearer key; `fmd_http_requests_total{auth="token",…}` labels those
  requests) and never demanded anywhere.
- `/healthz` + `/readyz` are plain reads (Docker healthchecks), reachable
  from any peer.
- **A reverse proxy is REQUIRED** (owner ruling 2026-12-27): only loopback
  and `FMD_TRUSTED_PROXIES` peers are admitted, the Host must be
  `FMD_PUBLIC_ORIGIN`'s (or a loopback name for local clients), and
  cross-origin writes / WebSocket upgrades are refused. A trusted proxy
  without `FMD_PUBLIC_ORIGIN` is a boot refusal (`FATAL: FMD_PUBLIC_ORIGIN
  is required when FMD_TRUSTED_PROXIES is set …`, exit 2). The bundled
  compose proxy listens on 127.0.0.1:8080 only; exposing it requires
  `docker/compose.public.yml` + SSO (`FMD_AUTH`). Refusals are
  403/421 envelopes naming the setting, logged once per peer per minute
  (`fmd: network guard: refused …`). `FMD_ALLOW_DIRECT=1` disables the
  peer check for tests (boot WARNING). Full reference:
  [REVERSE-PROXY.md](REVERSE-PROXY.md).
- The startup log states the auth posture (never the value):
  `fmd: auth: api key only (api token on; no user auth — the required reverse proxy owns it, docs/REVERSE-PROXY.md)`
  followed by `fmd: network guard: trusted proxies: …; public origin: …; direct access: refused`.
- Metrics: `fmd_http_requests_total{auth="none|token",…}`.
- Reverse-proxy recipes (Caddy/Traefik/nginx + Authelia/Authentik/PocketID
  forward auth): docs/REVERSE-PROXY.md. Let the proxy authenticate
  humans; the proxy gate covers the token read too — nothing inside the
  container re-authenticates. Never bypass SSO on "an Authorization
  header is present": a wrong token is served as anonymous.

### Upgrading a password-mode instance (BREAKING)

Instances that had `FMD_WEB_PASSWORD` set upgrade to token-only auth:
the env var is no longer read, the `POST /api/auth/login` endpoint is
gone (404), and existing sessions/cookies are simply ignored. The API
token continues to work unchanged (same value, same Bearer spelling).
Scripts that never used the password lose nothing; humans who relied
on the password gate must front the app with a reverse proxy (see
above) — the app itself no longer offers a login.

Key-rotation walk-through (executed): docs/API.md § *Key-rotation
runbook* and docs/evidence-api-scripting.md § 14.

## Proxy settings (§9/§10, SetProxy parity)

Settings → Proxy (and `GET/PUT /api/settings`, `PUT
/api/settings/proxy`) expose the GLOBAL proxy: exactly the FMD2
`SetProxy` five strings — `type` HTTP|SOCKS4|SOCKS5 (empty type = no
proxy), host, port (string), user, pass. The effective config is
applied to EVERY site hop and fails closed: module HTTP (info,
favorites checks, chapter hooks, the live-scrape walker, account
login, the registry Check probe), page images and covers. A
configured proxy that is down fails the request (`proxy connect
failed: …` / `proxy request failed via SOCKS5 proxy …`); nothing ever
falls back to a direct connection. The operator's proxy is pinned on
the transport, so a module's own `SetProxy` call cannot bypass it (no
bundled module calls it; FMD2 `httpsendthread.pas:838-874`).
The GLOBAL proxy also carries the platform sync traffic — the lua-tree
sync from GitHub (codeload zipball + api tarball fallback) and the
FMD2-DB catalog sync (commits API + blobs) — fail closed the same way:
with a dead proxy `POST /api/sync/modules` / `/api/sync/catalog/:id`
fail with `proxy request failed via …` and nothing goes direct. The
FlareSolverr sidecar fetches the site itself: the module's effective
proxy is forwarded on every solve (Browser sidecar profile, above).
Webhook deliveries ride the global proxy too (never a per-module
override), fail closed the same way: with a dead proxy the test-send
reports `proxy request failed via …` and nothing goes direct. The
webhook URL is operator configuration, so `FMD_HTTP_ALLOW_HOSTS` does
not apply to it; a LAN receiver must be reachable from the proxy.
Not proxied (operator infrastructure, not site traffic): the app →
sidecar request itself (compose network).

- Page images and covers obey the same `FMD_HTTP_ALLOW_HOSTS` list as
  module HTTP (loopback always allowed; exact host or `*`; private /
  link-local addresses refused even under `*` — IP literals AND
  hostnames whose DNS answer is private), re-checked on every
  redirect hop (at most 5, FMD2 `FMaxRedirect`). Narrowing the list to
  a site's own host therefore also blocks its off-domain image CDN —
  add the CDN host too.

- Per-module overrides: Settings → Modules → Configure → "Module proxy
  override" (or `PUT /api/modules/:id` with `proxy`). Explicit `null`
  clears the override back to "inherit the global proxy". The module
  summary carries the resolved override (`"proxy": null` = inherit).
- Precedence: module override → global → direct.
- Transport notes: the egress host policy applies to the proxy host
  too — proxies must listen on loopback or carry an
  `FMD_HTTP_ALLOW_HOSTS` entry. Plain-http targets through HTTP
  proxies use the absolute-form request line + `Proxy-Authorization`
  (basic); https targets ride a CONNECT tunnel (HTTP proxies) or a
  TLS-over-tunnel (SOCKS4(a)/SOCKS5), TLS-verified with SNI; SOCKS5
  gets RFC 1929 auth subnegotiation; SOCKS4 uses the 4a hostname form.

## Headless alerting: webhook, inbox, triage

The pipe runs with no screen open; these are the three places it
reports to. Full payloads and the cookbook: docs/API.md (§ *Webhook*,
inbox and triage routes).

- **Webhook** (at most one): Settings → Webhook or `PUT
  /api/settings/webhook` (`url`, optional signing `secret`, per-class
  toggles); `POST /api/settings/webhook/test` sends one test delivery
  and reports what happened. Classes: `chapter.downloaded` (each
  finalized chapter), `chapter.new` (each check that found chapters),
  `job.failed` (terminal download failures, one notice per site per
  15-minute window), and from the SCHEDULED check sweeps only
  `favorites.digest` (one summary per sweep) and `failure.digest` (check
  failures per site per 15-minute window) — a manual Check now / batch
  check reports in its response and `chapter.new`, not in a digest.
  `health.degraded` / `health.recovered` (one pair per episode of a
  stalled favorites scheduler or an unreadable `app.db`, toggle
  `health`). Delivery is at-least-once with 2 retries, then dropped
  (logged). Open `job.failed` and `failure.digest` windows (stored in
  app.db) and an open health episode (stored in the data-dir file
  `health-episodes.json`, not in app.db) survive a restart; each is
  delivered at most once after boot. A delivery whose every
  attempt failed on the global proxy is NOT dropped: it is held
  (`webhook_parked` log line) in app.db (`webhook.parked`, survives a
  restart) and redelivered on a backoff (30 s doubling to 15 min) once
  the proxy answers, with its original `sentAt`. Held deliveries are
  bounded — at most 100 (the oldest is dropped, logged) and 24 h each
  (then dropped, logged) — and redelivered AT MOST ONCE: an event leaves
  the store before its attempt, so a crash mid-attempt can lose that
  one, never send it twice. With a secret every attempt
  carries `X-FMD-Signature: sha256=<hex>`. Deliveries ride the global
  proxy. The inbox and triage below stay the source of truth.
- **Inbox**: `GET /api/inbox` (`newCount`, unacknowledged chapters
  newest first) — every chapter any check found, once.
  `POST /api/inbox/ack` / `POST /api/inbox/caught-up` acknowledge.
- **Triage** (the Attention tab): `GET /api/triage` groups failed
  downloads by cause (`site_dead`, `antibot`, `throttled`,
  `module_broken`, `engine_fault`, `other`); `failedTotal: 0` is the
  healthy state. `POST /api/triage/retry` retries one group, paced per
  host.
- **Logs and metrics**: every terminal download failure also writes one
  structured `"event":"job_failed"` line (alert on it in a log
  pipeline) and counts in `fmd_job_failures_total{lane,kind}`.

## Retention tuning (§9)

- Job history: terminal jobs (done/failed/cancelled) are pruned after
  30 days by default. Change the window in Settings → Job history or
  with `PUT /api/settings/retention` (`{"days": N}`, `0` = keep
  forever); it is stored in `app.db`, survives restarts and applies to
  the next prune sweep — no redeploy (`RETENTION_MS` in
  `server/src/jobs/queue/queue.ts` is only the default).
- WAL growth: auto-checkpoint is 1000 pages (tunable via
  `SqliteJobQueueOptions.walAutocheckpointPages`). If the `-wal`
  sidecar grows unbounded (watch `ls -la <dataDir>/app.db-wal` in the
  metrics-adjacent host monitoring), lower the page count or increase
  checkpoint headroom; a >100 MB WAL with a busy write path is the
  usual threshold to act at.
- WS event ring (D19): last 1000 events per job, 15 min max age —
  fixed bounds, no tuning knob by design.

## Troubleshooting

| Symptom | Meaning | First actions |
|---|---|---|
| `worker_stalled` failures (`fmd_job_failures_total{kind="worker_stalled"}`) | A Lua worker missed its event deadline twice (§4 watchdog) — non-HTTP hang in a module; or (since 0.7.0) the download-lane watchdog aborted a chapter run that reported no progress for `FMD_DOWNLOAD_STALL_TIMEOUT_MS` (default 10 min) and its retries were spent (see RELEASE-NOTES 1.0.0, Known issues: the 60 s module event deadline does not interrupt an event that is still running) | Check `fmd_module_request_latency_seconds` for the module; re-run the chapter (resume markers make it cheap); if one module stalls repeatedly, flag it known-broken upstream and disable it (`PUT /api/modules/:id {enabled:false}`) |
| `engine_oom` failures / RSS near budget | Engine pool memory (§5.12: 2 GB default budget) | Watch `fmd_engine_pool_rss_bytes` + GC counters; reduce concurrent downloads (queue concurrency per lane); pack failures under memory pressure are retryable by design (D16) |
| Pack failures (`fmd_job_failures_total{kind="pack"}`) | Packer hit its 512 MB per-job budget or disk full (D16) | Check disk headroom under `library/`; retry the job — packing restarts from persisted markers; persistent failures on one chapter → inspect the page set size |
| Sync rate-limit (403/429 in sync logs, batch stalls) | GitHub rate budget exhausted (§6.1: 10 req/s, burst 50) | The batch stops CLEANLY — pending catalog ids stay in `data/sync/catalog-batch.json`; wait for the rate window, then `POST /api/sync/catalog/all` resumes from ETags (unchanged blobs skip). Never loop-retry inside the window |
| /readyz 503 `bootstrap: …` / `bootstrap failed (attempt N): … — retrying in Ns` (a restart: `startup: …` / `startup failed (attempt N): …`) | D20 first-run bootstrap (or a restart's startup) still running, or failed and backing off | The bootstrap retries ON ITS OWN — indefinitely, capped exponential backoff 1.5 s → 60 s, until it succeeds or SIGTERM (`/healthz` stays 200, so the container is not restarted, and does not need to be). The reason carries the last failure: fix upstream reachability (GitHub codeload / FMD2-DB) and the next retry (≤ 60 s) completes it; stages already installed are skipped |
| `/api/info` 502 `… loopback transport refuses non-loopback host: <host> — set FMD_HTTP_ALLOW_HOSTS …` (boot log: `egress: FMD_HTTP_ALLOW_HOSTS unset — …`) | The module HTTP allow-list is empty: loopback-only, every live site call refused | Set `FMD_HTTP_ALLOW_HOSTS='*'` (the image + `docker/compose.yml` default) or a csv including `<host>` (and the site's image CDN), then restart. The process twin (`node server/dist/src/runtime-entry.js`) has no default |
| Boot exits 1 with `FATAL: <data dir>/app.db is not a readable SQLite database (SQLITE_NOTADB)` (or `SQLITE_CORRUPT`) | `app.db` is not a SQLite file any more: a partial copy, a bad restore, another file copied over it | Nothing was changed. Restore the whole data dir from a backup (Backup/restore). With no backup, move `app.db` (and any `app.db-wal`/`-shm`) aside and boot: the app starts as a first run — favorites, settings and the download history are in the moved file |
| /readyz 503 `catalogs (…): file is not a database` | Catalog file corrupted (partial copy, bad restore) | /healthz stays 200 — do NOT restart-loop. Re-sync that catalog: `POST /api/sync/catalog/<ID>` (a missing/corrupt installed copy drops its stored ETag and is fetched unconditionally, then re-installed atomically), or restart (the bootstrap re-syncs a bootstrap catalog whose db does not verify), or full restore from backup (see Backup/restore) |
| Catalog sync `failed` with `invalid-catalog: <reason>` | The downloaded catalog failed the pre-install probe (zero-byte, not SQLite, `quick_check` failure, no `masterlist` table) | Nothing was replaced: the previous catalog (if any) keeps serving. The batch keeps the old ETag, so the next sync retries the upstream file; persistent failures = a broken FMD2-DB upload upstream |
| Queue depth grows, nothing claims | Lane stopped / worker drain stuck | `GET /api/jobs?state=queued` for the lane; restart is safe: a SIGTERM drain hands in-flight downloads back to the queue (`retry`, never `failed`), and after a SIGKILL/crash the orphaned `running` rows re-enter as `retry` at boot — progress (resume markers) preserved either way |

### Library: a series split into two folders

In 0.7.0 and earlier, a download started from the manga page after
**Favorites → Transfer site** could open a second folder,
`<title> [<site id>]`, next to the series' folder (`<title>`). Favorite-made
auto-downloads kept going to the original folder. From story 63 on, both
kinds of download go to the folder the favorite already uses. fmd-web never
moves, merges or deletes files on its own, so a series that was already split
keeps both folders until you merge them:

1. Look up the two folders: the manga page's Files section (each row shows
   its path), or `GET /api/library/title-files?moduleId=…&url=…`.
2. Move the chapter files from `library/<title> [<site id>]/` into
   `library/<title>/` (the server can keep running). If `library/<title>/`
   already holds a file with the same name (both sites name chapters
   "Chapter N"), do not move that one: keep the copy in `library/<title>/`
   and delete the duplicate folder's copy.
3. Library → **Rescan** (or `POST /api/library/rescan`; the manga page's
   per-title Rescan works too). Rescan re-links a file moved between two
   folders of the SAME series when exactly one file of that name is there:
   the report counts it under `relinked` and the chapter reads `downloaded` at
   its new path. Rescan knows which folders belong to the series from the
   folder names it recorded for it and from the favorite's folder.
4. Same-name files from step 2: the kept file stays linked to the chapter
   of the site that downloaded it into `library/<title>/`. A file is never
   linked to two entries, so the other site's chapter stays `missing`, and
   no Rescan changes that. Delete that leftover entry: Library →
   **Missing** filter → the row's ⋯ menu → **Delete file…**, or
   `DELETE /api/library/<id>` (the `id` in title-files or in the Rescan
   report's `missing`). Its file is gone, so only the entry is removed; the
   kept file is not touched. The chapter then reads **no file recorded**
   on the new site's manga page. It stays in the downloaded list, so it is
   not downloaded again.
5. Remove the empty `<title> [<site id>]` folder.

What a leftover means after step 3:
- A chapter that reads `missing`, with no orphan file, after the same-name
  case of step 2: that is step 4.
- A missing + orphan pair (listed by a full Library Rescan; the per-title
  Rescan only lists orphans in the series' own folders): Rescan found two or
  more files with that name, or the file went into a folder that is not one
  of the series' folders. Leave exactly one copy in `library/<title>/` and
  run Rescan again.

The duplicate folder name stays recorded for the new site's absolute URL.
While the series is followed, the favorite's folder takes priority over it,
so no download recreates the duplicate. If you unfollow the series and then
download from its manga page, that download goes to `<title> [<site id>]`
again.

### Phase-3 e2e gate (`scripts/e2e.sh --phase3`) — failure artifacts

The download-engine gate runs after the Phase-2 scenario in the same
stack (compose when docker is available, the process-mode twin
otherwise):

```sh
bash scripts/e2e.sh --phase3
```

Scenarios (web/e2e/download-flow.spec.ts, Playwright project
`phase3`): ① enqueue from the Manga page → WS progress → packed file in
Library → artifact downloaded from `/api/library/:id/file` and
validated by walking the ZIP central directory; ② slow-image injection
(mock `/_control/slow`) → cancel from Downloads → `cancelled` →
re-enqueue resumes from the persisted 'D' markers (mock `/_stats`
request counts prove already-downloaded images are NOT re-fetched);
③ injected 500s (`/_control/fail500`) → job `retry` state visible →
eventual success.

On ANY failure the script exits non-zero and copies the Playwright
failure artifacts to `e2e/.tmp/artifacts/playwright/` (config:
`trace: 'retain-on-failure'`, `screenshot: 'only-on-failure'`,
output dir `FMD_E2E_TRACE_DIR`):

- `trace.zip` — open in the trace viewer
  (`npx playwright show-trace e2e/.tmp/artifacts/playwright/<test>/trace.zip`)
  for the full action-by-action timeline, network log, and console.
- `error-context.md` + `test-failed-1.png` — the page snapshot at
  failure.
- The mock's request log (`e2e/.tmp/logs/mock.log`, or
  `GET 127.0.0.1:8091/_requests` while the stack is up) shows exactly
  which upstream requests the failed run made — cross-check the
  `/_stats` counters the assertions key on.

A green run leaves no trace artifacts (retained on failure only).

## Local operations (existing sections)

### Phase 0 toolchain

- Local CI gate: `npm run ci` (or `make ci`) — contract → lint →
  typecheck → test → corpus.
- Tests are offline; nothing in `npm test` reaches the network.
- Container: `docker compose -f docker/compose.yml up --build` →
  `curl http://localhost:8080/healthz` (through the bundled Caddy
  proxy; the app's own port 3000 is not published).

### Runtime (server/src/runtime-entry.ts)

- Boot: assemble the real services (module sync, catalog sync, engine
  live info, SQLite §10 job store), listen, then run the D20
  bootstrap with /readyz gating (503 + stage `reason` → 200 when done).
  `/healthz` is liveness-only and stays up throughout.
- D20 first-run bootstrap: empty data dir (no `data/lua/modules` +
  `data/sync-state.json`) → module sync against the configured pin;
  registry sweep; catalogs listed in `FMD_BOOTSTRAP_CATALOGS` (csv)
  without an install receipt → §6.1 commits check + blob sync. Every
  stage skips when its artifact is installed, so restarts resume.
  Catalogs are installed on the FIRST RUN only (story 43):
  `data/bootstrap-state.json` is written `pending` before the first
  sync of an empty data dir and `complete` when it finishes; a data dir
  with modules or catalogs but no marker (0.5.0 and older) is adopted as
  `complete`. Past the first run a listed catalog is only REPAIRED (its
  receipt or db is on disk but does not verify), never installed, so
  readiness does not depend on FMD2-DB; `/readyz` reasons read
  `startup: …` instead of `bootstrap: …`. Deleting the marker on a
  populated dir re-adopts it; it never triggers a re-install.
  A failed bootstrap is retried indefinitely with capped exponential
  backoff (1.5 s doubling to 60 s; `BootstrapRunner.runUntilDone`)
  until done or SIGTERM — the first retry covers compose start-order
  races, a longer upstream outage no longer leaves the process
  permanently unready behind a green `/healthz` (pre-fix: 3 attempts,
  then "giving up" forever). Log: `bootstrap: attempt N failed —
  retrying in Xms …`; /readyz carries the reason and countdown.
- Env surface: `FMD_WEB_DATA_DIR` (data root), `PORT`,
  `FMD_WEB_API_TOKEN` (auth — § *API token (R4)*
  below; the removed `FMD_WEB_PASSWORD` is no longer read),
  `FMD_WEB_SECRET` (account + settings-secret sealing; overrides `secret.key`),
  `FMD2_REPO` / `FMD2_LUA_SHA` / `FMD2_CODELOAD_URL` (module pin, D9),
  `FMD_DB_URL` / `FMD_DB_API_BASE` (catalog upstream override),
  `FMD_BOOTSTRAP_CATALOGS`, `FMD_BOOTSTRAP_DISABLE` (D20 disable,
  below), `FMD_HTTP_ALLOW_HOSTS` (non-loopback hosts module HTTP may
  reach over http/https — csv, `*` = any public host; live site traffic
  requires it; TLS-verified with SNI; loopback is always allowed;
  private/link-local targets stay refused even under `*` — IP literals
  in any spelling AND hostnames whose DNS answer holds any private,
  loopback, link-local, CGNAT, ULA or multicast address (checked at
  connect time on the address the socket actually dials, so DNS
  rebinding cannot slip past). By design: `localhost` and 127/8 / `::1`
  IP literals may reach loopback (a DNS name that merely starts with
  `127.`, such as `127.0.0.1.nip.io`, is an ordinary name and refused), and a host named EXACTLY in the list (a LAN site, a compose
  container) may resolve privately; `*` never admits a private address.
  Proxied hops are resolved by the proxy (SOCKS5 uses remote resolution,
  socks5h; SOCKS4 is socks4a), so through a proxy the private-address
  guard sees only IP literals: a hostname that resolves privately is
  reached if the PROXY can reach it, and `/api/info` reports the answer's
  status (`details.httpStatus`). Use a proxy that cannot reach your
  private ranges (1.0 battery OP-01). The browser sidecar's targets are
  checked the same way before they are sent (Browser sidecar profile,
  above). The transport re-checks the
  same set. Code default empty = loopback-only;
  the image ENV and `docker/compose.yml` ship `*`, the e2e overlay pins
  `e2e-mock.test`. The boot log states the posture (`egress: …`) and a
  refusal names the variable and the fix), `FMD_STATIC_DIR` (SPA dist),
  `FMD_BOOTSTRAP_DELAY_MS`
  (demo/e2e stage pacing; leave 0 in production),
  `FMD_NORMALIZE_PATHS` / `--normalize-paths` (D5 filename opt-out,
  below).
- SIGTERM drain: bounded 25 s (`DRAIN_TIMEOUT_MS`, server/src/runtime-entry.ts) —
  stops accepting, logs the queued-job summary, closes catalog stores,
  disposes engines, exits 0. Log-asserted by scripts/e2e.sh. A normal
  drain takes milliseconds; the 25 s is the bound, after which the
  process exits anyway.
  - Connections first. The listener closes at once (`drain: stopped
    accepting connections`), and open WebSockets get a close frame
    (1001). Idle keep-alive sockets (a reverse proxy's pool) are closed
    and re-swept every 50 ms. Requests in flight and WebSockets that are
    closing get 5 s (`CONNECTION_GRACE_MS`). After that, every socket
    the server accepted that is still open is destroyed, including
    WebSocket peers that never answered the close frame (a sleeping tab,
    a half-open connection behind the proxy), and the drain logs
    `drain: destroyed N lingering connection(s) …`. The drain then logs
    `drain: all connections closed (…ms)` and flushes the stores. If the
    server still has not reported closed 500 ms after the grace, the
    drain logs `drain: connections not confirmed closed … — flushing
    anyway` and flushes regardless. The flush always runs within ~5.5 s
    of SIGTERM, long before the 25 s bound. A socket that lingers (one
    that connected but never sent a request, or a mute WebSocket) costs
    the full 5 s.
  - Stop grace: docker's default is 10 s, then SIGKILL — shorter than
    the bound. docker/compose.yml therefore sets `stop_grace_period:
    30s` on `app` (pinned ≥ bound + 3 s by
    server/test/docker/compose-stop-grace.test.ts); with plain `docker
    run` pass `--stop-timeout 30` (README). docker/compose.e2e.yml has
    used 30 s all along; before 0.6 the shipped compose did not.
  - PID 1: compose and the README `docker run` use `init: true` /
    `--init`, so PID 1 in the container is docker-init (tini) and node
    is its child; tini forwards SIGTERM and reaps node at once. Without
    `--init`, node itself is PID 1.
  - Measured (4-vCPU arm64, populated data dir, 454 modules): SIGTERM
    after ready → exit in ~50 ms; SIGTERM during the boot registry
    sweep → ~30-50 ms (the sweep yields to the event loop between
    module files). `server/test/runtime/drain.test.ts` pins SIGTERM →
    exit < 3 s for a READY process with a queued job on the e2e fixture
    tree; it does not cover a drain with downloads in flight, which can
    take longer (in-flight downloads are interrupted and requeued).
  - Outside a container, a backgrounded process whose parent shell has
    exited is reaped by the host's init: a `ps` loop can list it as a
    zombie (`Z`) for several seconds after it exited — that is the init's
    reap cadence, not the drain.
- One-command verification: `bash scripts/e2e.sh` (compose stack when
  docker is available, process-mode twin otherwise) — see README. The
  compose leg is validated with the real compose implementation in both
  modes by `scripts/compose-check.sh` (daemon-less `docker compose
  config` render + effective-config asserts + digest-pin freshness).

### First-run bootstrap (D20) — the three knobs

| Knob | Default | Effect |
|---|---|---|
| `FMD_BOOTSTRAP_CATALOGS` | the three starter catalogs | csv of catalog ids the bootstrap installs on an empty data dir, on its first run only (after the §6.1 commits check, one call) |
| `FMD_BOOTSTRAP_DELAY_MS` | `0` | Minimum wall time per stage — demo/e2e affordance that makes the progress banner/log stages observable; leave 0 in production |
| `FMD_BOOTSTRAP_DISABLE` | unset | `1` = the ENTIRE first-run sync is skipped: the bootstrap short-circuits to done (log: `bootstrap: disabled (FMD_BOOTSTRAP_DISABLE=1) …`), zero sync jobs enqueued, zero upstream traffic, and `/readyz` is green on an empty data dir (the lua-tree readiness check is dropped with the bootstrap — the operator owns provisioning) |

Disabled-deployment procedure: boot with `FMD_BOOTSTRAP_DISABLE=1`,
provision the data dir yourself (mount a prepared `lua/` tree +
`catalogs/*.db` + receipts, or restore a backup), then either keep the
flag set permanently (updates then run through
`POST /api/sync/modules` / `POST /api/sync/catalog/all` on your
schedule) or unset it for the next restart to let the bootstrap resume
the SHA-gated remainder. While the registry is unprovisioned, live info
answers 503 with the `FMD_BOOTSTRAP_DISABLE=1` reason instead of the
bootstrap-still-running one.

Since 0.6.0 (story 43) the resumed bootstrap no longer INSTALLS
catalogs on a provisioned data dir: a dir that holds modules or
catalogs is recorded as bootstrapped (`bootstrap-state.json`), so a
default or `FMD_BOOTSTRAP_CATALOGS` id you did not provision stays
uninstalled — only provisioned ones whose receipt or db fails
verification are re-synced. Install the rest with
`POST /api/sync/catalog/<ID>` or Settings → Sites. The flag itself never
writes the marker.

### Filename parity vs Linux-normalized (D5)

Filename resolution defaults to **Windows-desktop parity** (D5):
FMD2's tail truncation over `CurrentMaxFileNameLength` (HEAD deleted,
TAIL survives; 0 = no limit). Switch to **sanitized Linux-normalized
paths** with `FMD_NORMALIZE_PATHS=1` (env) or the `--normalize-paths`
CLI alias: same symbol sanitization, control units (C0 + DEL) deleted,
and the tail truncation NOT applied. The switch is one policy function
in `@fmd/contract` (`applyFileNamePolicy`) both filename resolvers
share — resolution order and sanitization are identical in both modes.
Flag unset = byte-identical to the pre-switch goldens.

### Catalog sync (§6)

- Layout: `data/catalogs/<ID>.db` (read-only, rollback-journal) +
  install receipts `data/catalogs/<ID>.meta.json`; FTS sidecars
  `data/fts/<ID>.db`; batch state `data/sync/catalog-batch.json`;
  scratch `data/tmp/` (cleaned after each install, and swept at boot
  for crash leftovers — as are orphan `.lua.previous-*` backups and
  `.sync-*` module staging dirs; a `lua/` lost mid-swap is restored
  from its backup at boot). Every extracted catalog is probed (SQLite
  header, read-only open, `PRAGMA quick_check`, the `masterlist`
  columns) BEFORE it may replace the installed copy. Syncs of one id
  are single-flight (a second request joins the running one).
- Extractor binary resolution: `FMD_CATALOG_7ZZ` → `7zz` → `7za` on
  PATH → the 7zip-bin binary shipped via node_modules (Dockerfile
  smoke-checks it at image build). Point `FMD_CATALOG_7ZZ` at an
  apt-installed `7zz` to override.
- Rate budget: 10 req/s, burst 50 (token bucket, §6.1); rate-limit
  behavior → Troubleshooting below.
- Catalog files are NEVER written after install (read-only attach);
  if a `-journal`/`-wal` file ever appears next to a catalog db, that
  is a bug — the invariant test in `server/test/sync/db/` enforces it.
- Interrupted installs are safe: catalogs land via atomic rename from
  a temp dir; a crash leaves the previous catalog (or none) visible
  and the temp extraction inert under `data/tmp/`.

### Live smoke suite (nightly, opt-in; §13.2)

- The nightly live smoke drives real upstreams and updates the §15
  pass-rate table; its rates feed `fmd_corpus_pass_rate` via the
  runtime's corpus provider. Run it from an operator schedule, not
  inside the container boot path.
- Suite command (writes the committed artifact):

  ```bash
  npx tsx server/tools/smoke/run.ts --live --suite   # → docs/live-smoke-report.json
  ```

  Per-site budget: ≥1s between requests to the same host (enforced
  in-process), fixed UA `fmd-web-live-smoke/1.0 (…)` on every request,
  curl 30s cap, 8 MiB body cap. A full 12-site run lands in the
  minutes range. The report's `requestLog.violations` MUST be empty;
  non-empty means the pacing/UA invariant broke and the run's rates
  are not comparable.
- Network-unavailable fallback: when the operator environment cannot
  reach the seed sites, the SAME code path is verified against a
  loopback mock cluster (worker-thread servers, one per site + D18
  probe routes):

  ```bash
  npx tsx server/tools/smoke/run.ts --suite --mock \
      --blocker-note "worker env cannot reach the seed sites"
  ```

  The blocker note is mandatory and lands verbatim in the report so a
  committed mock-cluster report can never be mistaken for live
  evidence.
- Report staleness (wired into the workspace board monitor): every
  monitor run appends one staleness line for
  `docs/live-smoke-report.json` to the monitor's status log — `STALE`
  when the report is missing or its `generatedAt` is older than 7
  days, `OK (age N d)` otherwise. Log line only; nothing gates on it
  and no ALERT is written.
- Failure classifications: `transport` = the site/CDN was unreachable
  (DNS/TLS/timeout — retry later); `http` = the site answered but the
  module flow failed (check the detail: net status, event deadline);
  `setup` = the module failed to load at all (the detail carries the
  last host error — e.g. MangaPlus's proto read through the VM io
  layer); `dispatch`/`host-error` = engine-level failures;
  `skip:account-gated` = account-gated site, no credentials configured
  (expected-skip; excluded from pass rates).

#### D18 flip procedure (zstd add-on trigger; DESIGN D13/D18)

The §5.4 shim advertises `Accept-Encoding: gzip, deflate, br` (zstd
omitted, D13) and the v1 decoder covers exactly those. The smoke
suite inspects every response (advertised vs `Content-Encoding` vs
body decodability) and emits structured findings in the report's
`d18` block:

- `undecodable-body` (**d18-hit**) — the module received undecoded
  garbage under a claimed encoding, or the decode pass died (curl
  error 61); counts toward the trigger.
- `unadvertised-encoding` (info) — the server ignored the negotiation
  but the body decoded (e.g. curl handled it); does NOT count.
- `binary-body-without-encoding` (info) — integrity anomaly; does NOT
  count.

**Flip condition: ≥2 modules with d18-hit findings within one week.**
When it fires:

1. Enable the zstd decoder add-on in the HTTP response-decode path
   (the §5.4 transport's decode chain).
2. Add `zstd` to the advertised header — `ACCEPT_ENCODING_NO_ZSTD` in
   `server/src/engine/shims/http-headers.ts` becomes
   `gzip, deflate, br, zstd` — and update the D13 decision-log row
   (DESIGN.md D18) to record the flip.
3. Re-run the suite for one more week: d18-hits for the affected
   modules must drop to zero (they reclassify as advertised+decoded).
4. Record the flip in the evidence doc with the report excerpts as
   provenance.

Until it fires, detector findings are monitoring signals only — no
decoder change, no header change. Note on wire truth: requests that
carry no explicit `Accept-Encoding` inherit curl `--compressed`'s own
list (incl. zstd for this build); the D18-relevant scenario rides the
pipeline's explicit D13 header and stays fully detectable.

### Volumes & permissions (non-root container)

The image runs as the `node` user (uid/gid 1000). The data root
`/app/data` (env `FMD_WEB_DATA_DIR`) holds `app.db`, `library/`,
`lua/` + `sync-state.json`, `bootstrap-state.json`, `catalogs/`,
`fts/`, `covers/`, `downloads/`, `staging/`, `sync/` and `tmp/` (the
table in Backup / restore says what each one is).

- **Named volume (default, `docker/compose.yml`):** the Dockerfile
  pre-creates `/app/data` and `chown node:node`s it BEFORE the
  `VOLUME`/`USER` stages, so a fresh named volume inherits `node`
  ownership on first mount. Nothing to do.
- **Bind mount:** the host directory must be writable by uid 1000 —
  `sudo chown -R 1000:1000 /srv/fmd-data` (or `chmod` a dedicated
  group). A wrong owner surfaces as `SQLITE_CANTOPEN`/`EACCES` on boot
  (troubleshooting below); the container cannot fix it (non-root by
  design).
- **Backup/restore** interacts with volumes via the Backup/restore
  section above — stop the app (or take the Live backup recipe's
  `sqlite3 .backup`) so `-wal`/`-shm` sidecars are folded in before
  copying; a named volume is copied out through a throwaway container
  (Cold copy).
- **Library output:** downloads land under `data/library/` (inside the
  same volume); to serve them from the host, mount the volume (not a
  second path) or point `FMD_WEB_DATA_DIR` at the mounted tree and keep
  the uid-1000 rule.
