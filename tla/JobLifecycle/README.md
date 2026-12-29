# JobLifecycle — fmd-web download job lifecycle (TLA+)

Spec: `JobLifecycle.tla`. Configs: `MC*.cfg`. Run everything with `./run_all.sh` (or one config:
`/workspace/.local/tla/tlc -config MC.cfg JobLifecycle.tla`). Reproducing tests:
`server/test/tla-repro/job-lifecycle-duplicates.test.ts` and
`server/test/tla-repro/job-lifecycle-cancel-delete.test.ts`
(run with `node_modules/.bin/vitest run <file>`; both offline, loopback fixture site only).

## The protocol in plain words

* **Rows** live in the SQLite `job` table. Allowed states follow `TRANSITIONS` (`jobs/lanes.ts:13-20`):
  queued→running|cancelled, running→retry|done|failed|cancelled, retry→running|cancelled. The
  terminal states are done, failed and cancelled. Every state write goes through
  `SqliteJobQueue.transition` (`queue.ts:529-567`): an `assertJobTransition` check, then a
  compare-and-swap `UPDATE … WHERE id AND state=@from`. A lost race throws
  `InvalidJobTransitionError`. A row may also be DELETEd in any state (`queue.ts:513`).
* **Claim** (`queue.ts:330-346,397`): one `BEGIN IMMEDIATE` `UPDATE … RETURNING` takes the first
  `queued`/`retry` row with `paused = 0` and `next_attempt_at` elapsed. It sets the row to running and
  does attempts+1.
* **Lane runner** (`queue.ts:828-917`): `parallelChapters` slots. Each slot claims a row, awaits the
  handler, then calls `applyOutcome`: done / retry (with backoff stamp while attempts < maxAttempts,
  otherwise failed) / failed. Only `InvalidJobTransitionError` is swallowed, as the "benign
  cancelled-while-running race".
* **Download handler** (`runtime/download-lane.ts:718-1018`): await the host pacer (754), await
  createHooks (764), **register** the run in the `ActiveDownloadRegistry` (799), await `runner.run()`
  (800), **unregister** (801), await pack (928). Then a *synchronous* stretch: `library.finalize`
  (atomic rename, 943), `recordLibraryFile` (950), `completeChapter` = downloaded_chapters ledger (964),
  `setProgress{libraryPath}` (974), webhook, return done. Finally await `hooks.dispose()` (1015).
* **API** (`RuntimeJobService`, `download-lane.ts:243-576`):
  * cancel and pause on a running row call `cancelRunning`, which only reaches **registered** runs, and
    then set the row to cancelled.
  * resume/retry/redownload of a terminal row creates a **chained** fresh row under `<key>#n`, chained
    off *that row's own key*.
  * delete removes the row in any state (optionally the artifact too).
  * Bulk pause, resume and delete-completed loop over a snapshot of the list.
  * Idempotency is key-scoped only. Favorites auto-download enqueues **without a key**
    (`assembly.ts:1028`).
* **Boot**: `recoverOnOpen: true` (`assembly.ts:679`). `recoverOrphans` turns every running row into
  retry (`queue.ts:378`). SIGTERM drain (`runtime-entry.ts`, `assembly.ts:1325`) stops claiming and
  lets in-flight handlers settle, bounded by a timeout.
* **No stale-claim watchdog is wired.** `staleRunningJobs` (`queue.ts:674`) has no production caller.

## Abstractions

These are listed in full at the top of the spec (A1–A10). The main one is A1: Node is
single-threaded, so only the handler's `await`s are interleaving points.

* claim → handler start → the "cancelled before start" check (736) is one synchronous tick, so **that
  check can never fire**.
* finalize → record → ledger → progress is one synchronous stretch. It is split into separate steps
  only so that a crash can land between them. The predicate `Busy` blocks every other actor while a
  worker is inside it.
* Network and storage failure modes are collapsed onto the three outcomes the lane actually sees (A4,
  A5).
* The idempotency chain is bounded (NMax = 2, MaxDepth = 2). Hitting the bound behaves like the code's
  409 exhaustion. This can only suppress inserts, so the duplicate findings stay valid.

## Properties

Safety (invariants and action properties):

| id | property | meaning |
|---|---|---|
| S1 | `NoDoubleClaim` | a job is never held by two lane slots |
| S2 | `PausedNeverClaimed` | a running row never carries the hold |
| S3 | `TransitionsLegal` (action) | only TRANSITIONS edges + create + delete; terminal states absorbing |
| S4 | `RecoveryPreserves` (action) | boot recovery keeps the live set and never resurrects a terminal row |
| S5 | `DoneImpliesLedger` | done ⇒ ledger row ∧ (file at final path ∨ user/operator removed it) |
| S6 | `LedgerImpliesFile` | ledger ⇒ file + library_files row (unless user/operator removed) |
| S7 | `KeyUnique` | model sanity (UNIQUE idempotency_key) |
| F1 | `NoEffectAfterCancel` | no finalize/ledger write by a handler whose row is already cancelled/deleted |
| F2 | `NoDeleteCrash` | deleting a running job does not take the process down |
| F3 | `AtMostOneLiveKeyed` | ≤ 1 live row per idempotency-key lineage (the "double-submit protection extends across the chain" promise, `download-lane.ts:307-308`) |
| F4 | `AtMostOneLiveKeyless` | ≤ 1 live favorites (keyless) row per chapter |
| F4b | `AtMostOneLivePerChapter` | ≤ 1 live row per chapter (any key) |
| F5 | `NoConcurrentChapterRuns` | no two handlers in flight for one chapter (they share one work dir) |
| F7 | `NoOrphanArtifact` | no library file without a library_files row once nothing is in flight |

Liveness (checked under `FairSpec`):

| id | property | fairness / finite-failure assumptions |
|---|---|---|
| L1 | `NoStuckRunning`: running ~> ¬running | WF on every worker step, Claim, Tick (time passes), Restart, DrainExit. Crashes, SIGTERMs, net/storage failures, API calls and operator actions are bounded by CONSTANT budgets, so they eventually stop. **No hangs** (`MaxHang = 0`); see F6. |
| L2 | `EventuallyTerminal`: (live ∧ ¬paused) ~> (¬live ∨ paused) | same as L1 |
| L3 | `HappyDone`: queued ∧ ¬paused ~> done ∧ file ∧ library row ∧ ledger | same fairness, no failures, no user actions besides creates |

## Results

Machine: TLC 2026.12, 2 workers. All runs are `./run_all.sh`. The "trace" column is the
counterexample/witness length in states. For temporal properties it is the lasso prefix.

| config | expected | result | distinct states | depth | trace | time |
|---|---|---|---|---|---|---|
| MC (2 slots, all failure kinds, bulk, keyless) | hold | **No error** (S1–S7) | 150,919 | 45 | – | 29s |
| MC_failures (1 slot, 3 jobs, 3 API calls, SIGTERM) | hold | **No error** (S1–S7) | 1,330,592 | 54 | – | 160s |
| MC_live (L1, L2 with all bounded failures) | hold | **No error** | 191,444 | 45 | – | 467s |
| MC_live_happy (L3, L1) | hold | **No error** | 3,701 | 25 | – | 18s |
| MC_fixed (F1, F2, S5, S6 with both fixes) | hold | **No error** | 11,448 | 37 | – | 11s |
| MC_find_cancel | F1 violated | violated | 1,504 | 9 | 9 | 8s |
| MC_find_delete | F2 violated | violated | 1,701 | 10 | 9 | 7s |
| MC_find_dupkeyed | F3 violated | violated | 103 | 6 | 6 | 6s |
| MC_find_dupkeyless | F4 violated | violated | 228 | 5 | 5 | 7s |
| MC_find_dupchapter | F4b violated | violated | 7 | 3 | 3 | 6s |
| MC_find_concurrent | F5 violated | violated | 73 | 6 | 6 | 6s |
| MC_find_hang | L1 violated | violated (F6) | 18 | 13 | 6 | 6s |
| MC_find_orphan | F7 violated | violated | 839 | 10 | 10 | 8s |
| MC_mutant_paused (claim w/o `paused=0`) | S2 must fail | **violated** | 31 | 3 | 3 | 6s |
| MC_mutant_cas (transition w/o CAS/assert) | S3 must fail | **violated** (cancelled→done) | 1,611 | 10 | 9 | 7s |
| MC_mutant_claimrace (SELECT/UPDATE split) | S1 must fail | **violated** | 113 | 4 | 4 | 5s |
| MC_mutant_norecover (recoverOnOpen=false) | L1 must fail | **violated** | 42 | 15 | 6 | 6s |
| MC_mutant_ledgerfirst (ledger before finalize) | S6 must fail | **violated** | 1,737 | 8 | 8 | 8s |
| MC_mutant_watchdog (hypothetical naive watchdog) | S1 must fail | **violated** | 153 | 7 | 6 | 6s |
| MC_witness_done | reachable | reached | 290 | 15 | **13** | 7s |
| MC_witness_retry (image failure → backoff → done) | reachable | reached | 919 | 22 | **22** | 6s |
| MC_witness_crash (crash → recoverOrphans → done) | reachable | reached | 1,398 | 18 | **16** | 7s |
| MC_witness_cancel (clean cancel) | reachable | reached | 5 | 3 | **3** | 5s |
| MC_witness_resume (cancel → resume K#1 → done) | reachable | reached | 316 | 15 | **15** | 6s |
| MC_witness_paused (held → resume → done) | reachable | reached | 287 | 15 | **15** | 7s |
| MC_witness_redownload (done → redownload → done) | reachable | reached | 541 | 26 | **26** | 6s |
| MC_witness_exhausted (retry budget → failed) | reachable | reached | 603 | 15 | **13** | 6s |
| MC_witness_parallel (2 slots, 2 chapters) | reachable | reached | 1,353 | 9 | **9** | 8s |

Every key safety property has a mutant that TLC breaks, and every success outcome has a witness, so
none of the passing results is vacuous.

## Findings (counterexamples against the FAITHFUL model)

### F1 — Cancel/pause of a running download does not win — **REAL BUG** (vitest-confirmed)

**Trace** (`MC_find_cancel`, 9 states): ApiCreate → Claim(w2) → **ApiSingle cancel** (the job is
parked on `pacer.acquire`) → Pacer → Hooks → Run(done) → Pack → **Fin while the row is cancelled**.

**Code:**
* `cancelRunning` → `ActiveDownloadRegistry.cancel` (`download-lane.ts:591-598`) only reaches runs
  registered at 799. Registration happens *after* the pacer wait (754) and createHooks (764), and the
  run is unregistered at 801, before pack/finalize.
* The "terminal-before-start" check (736) runs in the same synchronous tick as the claim, so it is dead.
* The comment at 750-752 ("cancel lands on the claim race above or through the active registry
  below") is therefore wrong for the pacer wait.
* Cancelled during the pacer wait, createHooks, pack or dispose, the row shows `cancelled` but the
  handler downloads, **finalizes the library file and writes the downloaded_chapters ledger**. The
  same happens for "pause" and "Pause All" on running rows, which are cancels.
* Inside the registry window there is a second, smaller hole: `run()` checks `isFinished()` before
  `cancelToken.cancelled` (`download-runner.ts:284-289`). A cancel landing after the last image still
  returns done.

**Repro:** `job-lifecycle-cancel-delete.test.ts` "F1". With the pacer gated, cancel returns
`cancelled` and `active.size === 0`. After the gate opens, the outcome is `done`, the `.zip` is in the
library and the ledger has the chapter.

**Fix shape** (verified in `MC_fixed`): re-read the row before finalize/ledger and abort if it is not
running, or register the cancel token before the first await.

### F2 — Deleting a running job crashes the server — **REAL BUG** (vitest + real-process confirmed)

**Trace** (`MC_find_delete`): ApiCreate → Claim → **ApiRemove** → … → Apply.

**Code:** `transition()` on the vanished row throws a plain `Error("transition target not found")`
(`queue.ts:531-533`). This is not an `InvalidJobTransitionError`, so it is re-thrown (911-912). It is
thrown again from runSlot's catch (`queue.ts:860`), so the `runSlot` promise rejects. Nothing awaits
`loopPromises` except `stop()`, and no `unhandledRejection` hook exists, so Node terminates.

**Repro:**
* The vitest "F2" shows `runner.stop()` rejecting with that message.
* A plain `tsx` script (LaneRunner + `RuntimeJobService.remove` on the running row) exits with code 1
  and the stack `queue.ts:533 ← applyOutcome 901 ← runSlot 860`.

**Recovery afterwards:** restart, then `recoverOrphans`. The model's L1/L2 still hold because Restart
is fair. A sibling path exists too: `setProgress` publishing on a deleted row throws "publish: job
vanished" (`download-lane.ts:194-196`).

**Fix** (verified in `MC_fixed`): treat a missing row like a terminal race in `applyOutcome`.

### F3 — One key lineage can hold two live jobs — **REAL BUG** (vitest-confirmed)

**Trace** (`MC_find_dupkeyed`): create K → cancel → create K again (chains K#1) → cancel K#1 → **Resume
All**. That one click produces K#2 (from the base row) *and* K#1#1 (from the K#1 row).

**Code:** `reenqueue` chains off **the row's own key** (`download-lane.ts:446-452`), and bulk resume
re-enqueues every cancelled row (556-562). The vitest also pins:
* single-row resumes of the base and of K#1;
* **delete of the base row frees key K**, so a client retry of the original POST inserts a fresh row
  next to a live K#1 (`queue.ts:409-419` only looks up the exact key).

### F4 — Resume of a cancelled keyless (favorites) row is not idempotent — **REAL BUG** (vitest-confirmed)

**Trace** (`MC_find_dupkeyless`): create keyless → cancel → resume → resume, giving 2 live jobs.

**Code:** `enqueueChained` with no key always inserts (`download-lane.ts:299-301`). The cancelled row
stays cancelled, so every "Resume All" re-enqueues it again. This contradicts the comment "a settled
queue reports affected: 0" (557-558); the vitest shows `affected` = 1 on the second pass.

Favorites auto-downloads are exactly these keyless rows (`assembly.ts:1028`).

### F4b — Manual download + favorites auto-download of the same chapter — **REAL (design gap)**

There is no chapter-level dedupe. A keyed POST and a keyless favorites row for one chapter coexist
(`MC_find_dupchapter`, 3 states).

### F5 — Two handlers in flight for one chapter — **REAL** (consequence of F1/F3/F4/F4b)

**Trace** (`MC_find_concurrent`): create K → Claim(w1) → cancel (w1 still parked on the pacer, not
aborted) → create K again (row is terminal, so K#1 is chained) → Claim(w2).

Both slots now run the same chapter in the **same work dir** (`download-lane.ts:724-727`). They share
image files, `markers.json`, the packer output and the final path. The impact is UNCONFIRMED (the
atomic marker/finalize renames limit the damage, but concurrent packing into one archive path can
collide). This requires `parallelChapters ≥ 2`.

### F6 — A hung await keeps a job `running` forever — **REAL design gap, impact UNCONFIRMED**

**Trace** (`MC_find_hang`): a lasso with the worker hung in pacer/hooks/run/dispose. Only a restart
clears it.

**Code:** `staleRunningJobs` exists, but nothing calls it. The §4 watchdog is not wired (docs vs code
disagreement). Whether a real await can hang forever depends on the request timeouts
(`setDefaultRequestTimeoutMs`) and module hooks, which are not modelled.

`MC_mutant_watchdog` shows that a *naive* watchdog (running→retry) would break S1. The hung-but-alive
handler and a new claimer would run the same job at once. A wired watchdog needs to abort the old
handler, for example through the registry, before re-queueing.

### F7 — Orphan library file — **REAL, low severity**

**Trace** (`MC_find_orphan`): create → claim → cancel → (F1) Fin → **Crash** before recordLibraryFile.

After the restart the row is cancelled and is not recovered, so the file sits at the final path with
no library_files row and no ledger. The same happens with no cancel if the user cancels or deletes the
retry row produced by `recoverOrphans`. `reconcile.ts:24` ignores unknown files ("adoption deferred").

### Notes (not counterexamples)

* **Ledger semantics.** delete(+data) removes the file and library_files row but **not** the
  downloaded_chapters ledger (`download-lane.ts:514-521`, `store.ts:779-797`). S5/S6 therefore exempt
  user/operator-removed artifacts (`urm`). The ledger means "was downloaded" (FMD2 parity), not
  "present on disk".
* **`recoverOrphans` is unconditional.** The doc comment says "no live claim in THIS instance", but the
  SQL is `WHERE state='running'` (`queue.ts:378-381`). That is safe because it only runs at boot in a
  single process. Two processes on one `app.db` would be unsafe; this is N/A here (one process per
  data dir).

## Coverage matrix

| failure mode / path | modelled by | properties exercised | result |
|---|---|---|---|
| Happy: enqueue → claim → download → pack → finalize → ledger → done | Claim, Pacer…Apply | S1–S7, L3 | holds; witness 13 states |
| Happy: two chapters in parallel (slot cap) | 2 workers | S1, F5 | witness 9 |
| Happy: held/add-as-stopped → resume → done | ApiCreate(p), ApiSingle | S2 | holds; witness 15 |
| Happy: cancel → resume (chain) → done | ApiSingle | S3, F3 | witness 15; F3 |
| Happy: done → redownload → done | ApiSingle | S5 | witness 26 |
| Crash/kill -9 at every await **and** between finalize/record/ledger/progress | Crash (+Busy split) | S4–S6, L1, L2 | holds; F7 (with cancel) |
| Restart + recoverOrphans | Restart | S4, L1 | holds; witness 16; mutant breaks L1 |
| SIGTERM drain (clean, or timeout = crash) | Sigterm, DrainExit, Crash | S1–S7, L1 | holds |
| Network timeout / reset / DNS / 403 / 404 / 429 / 5xx / truncated or zero-byte image | Run → retry (A4, NetFail) | L1, L2, S3 | holds; retry witness 22 |
| Anti-bot page / malformed or empty page list / GetPageNumber false | Run → failed (A4) | L2 | holds |
| Module/hook load error | Hooks → failed | L2 | holds |
| Never-responding peer / stuck dispose | Hang | L1 | **F6** |
| Upstream changes between attempts (page count) | absorbed by marker overlay (A4) | – | N/A: markers re-seed by index, outcome still done/retry/failed |
| Disk full / EACCES on image save | Run → retry (per-image failure) | L2 | holds |
| writeMarkers ENOSPC (281) | Run → failed (StoreFail) | L2 | holds |
| Pack failure (ENOSPC) | Pack → failed | L2 | holds |
| finalize copy/rename/fsync failure | Fin → failed (atomic, A5) | S5, S6 | holds |
| library_files / ledger write failure (SQLITE_FULL) | Rec/Ledg → failed | S5, S6, F7 | holds; a file without a row is possible (like F7) |
| Operator deletes/moves the library file | OperatorRemoveFile | S5, S6 (exempt) | reported via `urm`; reconcile marks missing |
| Corrupt markers.json | – | – | N/A: `readMarkers` returns undefined, so a fresh download (marker-store.ts:31-46) |
| Retry budget + backoff exhaustion | Apply (att ≥ MaxAttempts), Tick | L2 | holds; witness 13 |
| User cancel at any interleaving point | ApiSingle (cancel) | F1, F5 | **F1, F5** |
| User pause / disable (queued → hold; running/retry → cancel) | ApiSingle (pause) | S2, F1 | holds / **F1** |
| User resume / enable / retry / redownload | ApiSingle | F3, F4 | **F3, F4** |
| User delete (± data) of any row, incl. running | ApiRemove | F2, S5 | **F2**; ledger note |
| Bulk pause / resume all / delete completed | ApiBulk (all list orders) | F3, F4, S1–S7 | **F3, F4** (otherwise holds) |
| Duplicate / retried POST (same key) | ApiCreate | F3 | replay holds while live; **F3** after delete or chain |
| Favorites keyless enqueue (+ manual of same chapter) | ApiCreate(NOKEY) | F4, F4b | **F4, F4b** |
| Concurrent API calls | single-threaded, atomic (A1) | – | N/A: each call is one synchronous tick |
| Settings change (output format/template/folder) between attempts | not modelled (A6) | – | UNCONFIRMED: a re-finalize after a crash could write a second file name; parallelChapters needs a restart |
| Claim atomicity (BEGIN IMMEDIATE) | Claim / mutant | S1 | holds; mutant breaks |
| Paused guard in the claim SQL | Claim / mutant | S2 | holds; mutant breaks |
| CAS transition / assertJobTransition | Apply / mutant | S3 | holds; mutant breaks |
| Stale-claim watchdog | Watchdog (hypothetical) | S1, L1 | not wired (F6); a naive version breaks S1 |
| Rate limit / per-host pacer | Pacer step (await) | F1 | the pacer wait is the main F1 window |
| Retention prune of terminal rows | – | – | N/A to these properties: it only deletes terminal rows; behaves like a bulk delete of terminal rows, already covered |

## Reproducing tests

Both files PASS while the bugs are present: they pin the buggy behavior, with "should be" comments to
flip once fixed.

* `server/test/tla-repro/job-lifecycle-duplicates.test.ts`: F3 (×2) and F4 (×2).
* `server/test/tla-repro/job-lifecycle-cancel-delete.test.ts`: F1 (pacer-window cancel finalizes and
  writes the ledger) and F2 (lane slot loop rejects on delete).

## Status of F6 on main `6c16cb9` (story 31 phase 2)

The model was not changed or re-run. This is a code check of the one open finding.
Citations are at `6c16cb9`.

**F6 (a hung await keeps a job `running` until a restart): OPEN, by design, mitigated.**
* **Still unwired.** `staleRunningJobs` (`queue.ts:845-852`) has no caller anywhere in
  `server/src`. Its doc comment (`queue.ts:190-196`) records why: a naive running → retry
  watchdog double-claims a hung-but-alive handler (`MC_mutant_watchdog`), and claim-epoch
  fencing is needed first. Nothing else moves a `running` row except the handler's own
  outcome and `recoverOrphans` at boot (`queue.ts:839-843`).
* **Narrowed since 0.4.4.** The hang points the model lumps into `Hang` are now each bounded
  in the code:
  - engine RPCs carry a per-op deadline (`engine-thread.ts:324-342`). Chapter ops default to
    `DEFAULT_CHAPTER_OP_DEADLINE_MS` (`:85`), passed by `createDownloadHooks` (`:674-695`) and
    every `chapter.call` (`:768-781`);
  - image fetches abort on a timeout (`image-fetch.ts:116`);
  - packing runs under the 120 s `PackWatchdog` (`jobs/packers/watchdog.ts`);
  - the host pacer is a FIFO token bucket that its own timer refills.
* **Gap:** there is no lane-level bound. `LaneRunner` awaits the handler with no deadline of
  its own (`queue.ts:1051-1055`), so `L1 NoStuckRunning` holds only as long as every await in
  the handler keeps its own timeout. If an await without one is added, or an existing bound
  is missed, the row stays `running` and its lane slot stays occupied until the next restart
  (`recoverOrphans`), with no error shown.
* **Fix shape (unchanged):** a watchdog over `staleRunningJobs` that first aborts the old
  handler (through `ActiveDownloadRegistry`) and fences its late outcome with a claim epoch,
  and only then requeues the row. `MC_mutant_watchdog` is the check that a version without
  the fence must fail.

## Story 48: F6 fixed (`FixLaneDeadline`)

The LaneRunner stall watchdog (`server/src/jobs/queue/queue.ts` `runHandler`, lane option
`stallTimeoutMs`; the download lane sets `DEFAULT_DOWNLOAD_STALL_TIMEOUT_MS` = 10 min,
`FMD_DOWNLOAD_STALL_TIMEOUT_MS`). A handler that reports no progress for the bound is aborted
(`ctx.signal`; the download lane treats it like a cancel) and fenced (its later progress and outcome
are dropped; `ActiveDownloadRegistry.unregister` only removes its own hook). The runner applies
`retry` (failed `worker_stalled` once attempts are spent, cause `engine`, error "no progress for N s
(lane watchdog)") and frees the slot after at most `stallGraceMs` (30 s).

Model: action `LaneDeadline(w)`, enabled at any await (`pacer`, `hooks`, `run`, `pack`, `disp`) of a
hung or slow worker; weakly fair for a hung worker. The fenced handler is dropped from the model: once
aborted it reaches no side-effecting step (`stillRunning()` is false from then on), and the
regression test `server/test/runtime/download-lane-stall.test.ts` checks exactly that with the same
job re-claimed while the stalled run is still alive.

| config | expected | result |
|---|---|---|
| `MC_find_hang` (faithful) | L1 violated | violated (18 distinct, trace 6) |
| `MC_fix_hang` (`FixLaneDeadline`, L1 + L2) | hold | No error (75 distinct, depth 22) |
| `MC_fixed_hang` (2 slots, 3 jobs, a hang, bulk, keyless; S1-S7, F1, F2, TransitionsLegal, RecoveryPreserves) | hold | No error (15,347 distinct, depth 38) |
| `MC_witness_stall` (the stalled job still completes) | reachable | reached (trace 17) |
| `MC_fixed` (regression, flag off) | hold | No error (11,448) |
| `MC_mutant_watchdog` (naive watchdog, no fence) | S1 violated | violated |

`MC_mutant_watchdog` stays the negative control: a watchdog WITHOUT the abort + fence double-claims.
