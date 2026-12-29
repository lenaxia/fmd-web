# TLA+ models of fmd-web

Six bounded TLA+ models of the protocols where fmd-web had to be correct
unattended. They were written against the 0.4.4 code (each README models
the code as it was then, with `file:line` citations from that tree), found
the bugs that 0.5.0 fixes (the few still open are marked in the Status
column), and carry `fix_*` / `MC_fixed*` configs that state
the corrected protocol. Shared rules for every model: [`CHARTER.md`](CHARTER.md).

| Model | What it covers | Status | Fixed in 0.5.0 by |
|---|---|---|---|
| [`JobLifecycle/`](JobLifecycle/README.md) | download job states, lanes, cancel/pause/delete, resume, idempotency keys, crash recovery | F1–F4, F4b, F5 and F7 fixed (F4b and F5 by the one-live-job-per-chapter guard). **F6 is open by design:** a hung handler keeps its job `running` until a restart. The stale-claim watchdog stays unwired, because a naive one double-claims (`MC_mutant_watchdog`); it needs claim-epoch fencing first (commit `fdaaaf9`). Re-checked on main `6c16cb9` (story 31 phase 2): still open. Every handler await now has its own deadline, but the lane has no bound of its own ([status](JobLifecycle/README.md#status-of-f6-on-main-6c16cb9-story-31-phase-2)). **Story 48: F6 fixed** by the lane stall watchdog with abort + fence (`FixLaneDeadline`: `MC_fix_hang`, `MC_fixed_hang` pass; [§](JobLifecycle/README.md#story-48-f6-fixed-fixlanedeadline)). `MC_fixed` re-run on the 0.5.0 tree: no error, 11,448 distinct states | story 12 (`tsk-fabled-myriad-hauls`) |
| [`EngineState/`](EngineState/README.md) | engine worker offload, shared cookie jar, anti-bot solve, login, main-thread blocking; `SiteLimiter.tla` (image pool × per-host limiter) | F1–F5, F7 and F9 fixed (F5: the walk moved to its own thread in story 18). **F6 (anti-bot single-flight) is open.** Story 13 closed it by running every solve on one serial worker, but story 18's walk thread is a second solver per module, and `BypassGate` still has no production caller. Re-checked on main `6c16cb9` (story 31 phase 2): still open, with at most two concurrent solves per module, one per engine thread ([status](EngineState/README.md#status-of-f6-on-main-6c16cb9-story-31-phase-2)). **Story 48: F6 fixed** by a per-module solve lease shared by the engine threads; a waiter reuses the solve (`FixSolveLease`: `MC_fix_solver`, `MC_fix_solver_parallel`, `MC_fix_solver_live` pass; [§](EngineState/README.md#story-48-f6-fixed-fixsolvelease)). F8 (restart loses the cookie jar) remains a known limitation; only account login cookies are restored. F10 (no RPC cancel) and F11 (`MaxConnectionLimit` unused) are deferred observations | stories 13 + 18 (`tsk-wrinkled-sequoia-endures`, `tsk-ebony-henna-strolls`) |
| [`FavoritesPipe/`](FavoritesPipe/README.md) | scheduler → check → inbox + auto-download → lane → ledger, webhook digest | F1, F1b, F2 fixed (story 03). F3–F7 incl. F4b/F6b fixed (story 16). F8 fixed (story 02). F10 fixed (story 16, lane boot gate). F11 is covered by story 12's one-live-job-per-chapter guard. F12 and F15 are model artifacts; F16 corrected the proposed F9 fix. **F9, F13 and F17 are fixed (story 39, PR #20)**. Story 31 phase 2 modelled those fixes as shipped (flags `FixFinalizeIdem`, `FixSweepRound`, `FixSeedCount`, reconciled with main `fad175f`). On that model every safety combo and `fix_*` config passes, and so do the liveness configs, including the digest under overload. Each fix switched back off still shows its violation (`mutant_pre39_*`). **Open:** F14 (check-missing is not single-flighted, benign). **F18** (low) is a residual of the F17 fix: the seed bar is a count, so two truncated listings, or one that drops an old chapter while a new one appeared, still flood part of a 0.4.x backlog. **Story 48: F18 fixed** (order-independent seed: merged as a set, clears at the 0.4.x count or after 3 checks; `NoLateAbsorb` holds on a growing site in both list orders; residuals documented in [§12](FavoritesPipe/README.md#12-story-48-f18-fixed-an-order-independent-seed-rev-3-after-review-b1)). Results: [§11](FavoritesPipe/README.md#11-phase-2-story-39s-fixes-on-main-fad175f), phase 1 (`a276160`) in §10 | stories 02, 03, 16 (`tsk-pitchy-musket-endures`, `tsk-valiant-lobster-restricts`, `tsk-skilled-geyser-feels`); F11 by story 12; F9/F13/F17 by story 39 (`tsk-pristine-snorkel-drills`) |
| [`LibraryLayout/`](LibraryLayout/README.md) | folder claim, finalize, rescan/relink, operator actions; `LayoutMigration.tla` (boot-time layout migration) | F1–F10 (incl. F10b) fixed | story 11 (`tsk-dual-column-verifies`) |
| [`SyncInstall/`](SyncInstall/README.md) | catalog sync, module-tree sync and swap, D20 bootstrap | F1–F5 and F7–F9 fixed (F8: validate before replace). F6 fixed: the bootstrap retries with capped backoff instead of giving up after 3 attempts. F10 is model-expected and benign. Story 15 also fixed operator finding F12 (a pin bump runs module sync at boot). Story 31 added FIX flags for the shipped **catalog/bootstrap** fixes only. The module-tree fixes (F3, F4a, F5, F12) are not modelled; their regression tests are story 15's. On the flags, the F1, F2, F6, F7, F8 and F9 (offline operator) configs pass; F10 stays model-expected. `MC_catalog2` is a bounded check (`MaxCrash = 0`, and separately `MaxNetFail = 0`), which passes on both variants. A crash and a network failure in the same 2-catalog run are **not covered** (the 1-catalog `MC_catalog` covers that combination, faithful only). The full config was not completed (resource budget: more than 5 GB of TLC state). Results: [§8](SyncInstall/README.md#8-re-verification-on-the-050-code-story-31) | story 15 (`tsk-ebony-steeple-loses`); F6 by story 08 (`tsk-weathered-plaza-supports`) |
| [`WsBackfill/`](WsBackfill/README.md) | WebSocket hub ring, hello/backfill/resync, client cache convergence | F1–F9 incl. F1b fixed (F7 was latent; F9: REST reads carry the live progress) | story 14 (`tsk-usable-moonlight-reviews`) |

Every model has reachability witnesses (`MC_witness_*`, which TLC must
violate, so the safety results are not vacuous) and mutants
(`MC_mutant_*`, which remove one guard each, so TLC must find a
violation). The per-config verdicts, state counts and every counterexample
translated into a code scenario are in each model's README.

## Running

You need Java 11+ and `tla2tools.jar` from
<https://github.com/tlaplus/tlaplus/releases>. `tla/tlc` is the wrapper
every run script calls:

```sh
export TLA2TOOLS=/path/to/tla2tools.jar      # or drop it at tla/tla2tools.jar (gitignored)
tla/JobLifecycle/run_all.sh MC_fixed.cfg     # one config, ~1–10 s
tla/JobLifecycle/run_all.sh                  # every config of one model
cd tla/WsBackfill && ../tlc -config MC_fixed.cfg WsBackfill.tla   # TLC by hand
```

| Model | Run script | Output |
|---|---|---|
| JobLifecycle | `./run_all.sh [cfg…]` | one summary line per config; logs in `/tmp/opencode/joblife-*.log` |
| EngineState | `./run.sh [cfg…]` (`MC_*` → `EngineState.tla`, `SL_*` → `SiteLimiter.tla`) | `results/<cfg>.log`; `python3 trace_diff.py results/<cfg>.log` |
| FavoritesPipe | `./run_all.sh [name…]` (name without `MC_` / `.cfg`) | `results/<name>.out`, `results/SUMMARY.txt` |
| LibraryLayout | `./run.sh [cfg…]` (`MC_mig*` → `LayoutMigration.tla`) | `results/<cfg>.out`, `results/SUMMARY.txt` |
| SyncInstall | `./run_all.sh [glob]` | `results/<cfg>.log`, `results/summary.txt` |
| WsBackfill | `./run.sh MC_x.cfg` | `out/MC_x.log`; condensed trace on stdout (`trace.py`) |

Knobs: `TLC=<other wrapper>`, `TLC_WORKERS` (default 1), `TLC_HEAP`
(default `4g`), `TLC_TIMEOUT` (FavoritesPipe, SyncInstall, WsBackfill). The
FavoritesPipe and SyncInstall scripts put TLC's state in
`/tmp/opencode/tlc-*` and delete it after each run. They refuse to start
when that disk is more than `TLC_MAX_DISK_PCT` (75) % full, and they stop a run
whose state store passes `TLC_MAX_STATE_MB` (1024). Configs are
generated: `python3 gen_cfgs.py` (WsBackfill: `./gen.sh`) rewrites the
checked-in `.cfg` files. A full model sweep takes from minutes to about
an hour on one worker. Run one config at a time on shared machines.

Only the summary files are tracked. Raw TLC logs, traces and state
directories are regenerated and ignored (`tla/.gitignore`).

## Reproduction tests vs regression tests

The model READMEs cite reproduction tests at
`server/test/tla-repro/<model>-*.test.ts`. Those reproductions asserted
the **pre-fix** behaviour (each passed only while the bug was present),
so they were not landed. Each finding is pinned by a corrected regression
test, written to fail on the 0.4.4 code:

| Reproduction (not tracked) | Regression test on main |
|---|---|
| `job-lifecycle-cancel-delete` | `server/test/runtime/job-lifecycle-cancel.test.ts`, `server/test/runtime/job-lifecycle-delete.test.ts` |
| `job-lifecycle-duplicates` | `server/test/runtime/job-lifecycle-duplicates.test.ts` |
| `engine-state-jar-merge` | `server/test/engine/services/engine-state-jar.test.ts` |
| `engine-state-login-mainblock` | `server/test/engine/services/engine-state-login.test.ts`, `server/test/engine/services/engine-state-mainloop.test.ts` |
| `library-layout-findings` | `server/test/jobs/library/library-layout-findings.test.ts` |
| `sync-install-bootstrap` | `server/test/sync/sync-install-bootstrap.test.ts` |
| `sync-install-lost-pending` | `server/test/sync/db/sync-install-lost-pending.test.ts` |
| `sync-install-module-tree` | `server/test/sync/modules/sync-install-module-tree.test.ts` |
| `sync-install-nonce-collision` | `server/test/sync/db/sync-install-nonce-collision.test.ts` |
| `ws-backfill-hub` | `server/test/api/ws/ws-backfill-hub.test.ts` |
| `ws-backfill-client` | `web/test/ws-convergence.test.tsx` |

`server/test/tla-repro/favorites-pipe-engine.test.ts` and
`favorites-pipe-scheduler.test.ts` are tracked: they were rewritten to
assert the fixed behaviour (stories 02, 03, 16).
