# Evidence — tsk-daring-hurdle-kicks (test-suite honesty)

Branch `fix/test-honesty` (worktree `/workspace/wt/test-honesty`), base
`fixes/post-0.4.4`. Every item below gives its root cause, the fix, and
the regression proof. Logs live under `/tmp/opencode/th-*` on the dev
volume.

## Root causes and fixes

| # | Symptom | Root cause | Fix | Regression proof |
|---|---|---|---|---|
| 1 | `vitest run` EXIT 1 with all tests green: "ReferenceError: window is not defined … originated in web/test/install-progress.test.tsx … after test environment was torn down" | **Test harness.** RTL only self-registers `afterEach(cleanup)` when a GLOBAL `afterEach` exists; vitest `globals` is off here, so four DOM files never unmounted. `useSyncCatalogProgress`'s 250 ms poll outlived the jsdom env and its next `setState` reached react-dom → `window` gone. | `web/test/setup/rtl-cleanup.ts` as a root `setupFiles` entry (a125c5b). | `web/test/rtl-cleanup.test.tsx` fails on the old config (tree still mounted), passes now. |
| 2 | `cover-proxy.test.ts` "prunes the oldest cache entries" red in loaded full runs, green alone | **Product bug.** `prune()` ordered by the img file's `mtimeMs` alone; the kernel stamps mtime from a coarse clock, so back-to-back fills tie and readdir order decided which pair died — sometimes the cover just stored. | `prune(justWritten)`: the fresh entry is never the victim; ties break on the key (a7b8705). | "never prunes the entry it just wrote, even when file mtimes do not follow write order" — fails on old code. |
| 3 | `checkpoint.test.ts` 2 failures under full-suite load (evidence-cozy-piano-verifies.md:92-99) | **Test conflated disk latency with semantics.** The monitor's duration leg (`durationMs > 250`) fired when an fsync-bearing TRUNCATE took > 250 ms on a loaded disk — exactly the two non-stall assertions. | Injectable monitor clock; the drill steps a fake clock; the duration leg gets its own deterministic test (4084283). Not isolated — it is now load-independent. | New duration-leg test fails on the old monitor. |
| 4 | `drain.test.ts` "1 queued job(s) preserved" (most frequent full-suite red in shared logs) | Test enqueued an UNHELD job the download lane's 250 ms claim poll could start before SIGTERM. | Job created held (`paused: true`); byte-identical port of fix/job-lifecycle 810ce8f (5770dfd). | — (merges cleanly with 810ce8f) |
| 5 | Settings perf pair permanently exempt (`FMD_E2E_GREP_INVERT: 'Settings site list'`) | **Timing gate measured the runner.** rAF gaps are quantized to 16.7 ms; Browse desktop median measured 33.3 ms vs a 34 ms bar, mobile 66.6 vs 68 — one quantum of scheduler delay flips it. The Settings lists themselves measured median 16.7 ms on every run here; the other historical Settings @390 red was a real layout bug fixed at 48dd41d. | Shared harness asserts DOM facts after the list settles (frame-counted, not timed): bounded rows, contiguous window, rows cover the visible band, window follows the scroll, tail reachable, mount churn < 2× distinct. Frame gaps are report-only annotations. Exemption knob removed from ci.sh and release.yml. | Mutation A/B on ListPanel: unstable keys → old timing numbers would PASS (median 16.7 / worst 150 ms), new gate FAILS (inserted 4855 vs distinct 1010); dropping every 7th row → FAILS "rendered indices are contiguous". |
| 6 | Playwright `retries: 2` (cff2e21), comments said "One retry" | The retry consumer (search-scope:178) was a product race fixed by 41f0d77. | `retries: 0` on desktop + mobile. | 3 consecutive full smoke runs green at retries 0 (below). |
| 7 | (found at retries 0) `search-scope.spec.ts:157` strict-mode red | `getByText('Preferred')` is a substring match: it also hits the 'DeadPreferred' row that is on screen BEFORE the star (probe: substring=1 exact=0 before the click). Passing runs were VACUOUS (matched the row before the group rendered); runs where the group rendered first failed strict mode. | `{ exact: true }` — the group header. | — |
| 8 | (found at retries 0) `site-picker-smoke.spec.ts:340` "Installing the NoCatalogSite site catalog…" not found | Mock kept a transient state "observable" with a 300 ms `setTimeout`; on a loaded run the 404 landed, entries opened and the status withdrew before the assertion ran. | The sync POST is HELD until the test calls `mock.releaseSync()` after observing the transient. The same latent 500 ms timer in `install-progress-parity.spec.ts` gets the same gate (`releaseInstall()`). | — |
| 9 | vitest pool `ERR_IPC_CHANNEL_CLOSED` → ci.sh runs serially (eebb564) | **Not root-caused — evidence below.** | Serial kept; ci.sh now makes the next occurrence self-diagnosing (`--report-on-fatalerror` into `web/test-results/node-reports`, which the release workflow already uploads on failure). | Report generation verified locally with a forced OOM child. |

## Item 9 — why it stays open (tracking note)

- The only CI crash on record (run 47009455584, job 143923220829,
  step "Full gate battery", 74 s) exposes no reason anonymously: the
  check-run annotations only say "Process completed with exit code 1",
  logs and the failure-artifact zip are 403 without a token, and the
  dev sandbox has no GitHub credentials.
- It does not reproduce here: 3/3 consecutive full PARALLEL runs green
  (below). Sampled RSS of the whole vitest process tree: peak 2.1 /
  1.7 / 1.7 GiB; the largest single fork 673 MiB. A 16 GiB runner
  cannot be memory-starved by that, so "environment resource pressure"
  (22b4192 / eebb564's explanation) is not supported by the numbers;
  the other recorded instance (813a80f) was a local box with three
  extra worktrees resident.
- Next step: when a gates run crashes again, read
  `gates-failure-artifacts/web/test-results/node-reports/report.*.json`
  (JS stack, native stack, heap spaces of the dying fork) and fix the
  named cause; then drop `--no-file-parallelism`.

## Re-measurement

Unit suite (`node_modules/.bin/vitest run`, file parallelism ON, default
pool, 4-CPU cgroup shared with other workers):

| Run | Result | Wall | Load (1/5/15) | Peak tree RSS |
|---|---|---|---|---|
| 1 | 284 files / 2688 passed, 3 skipped, 0 errors, EXIT 0 | 177 s | 10.9 / 7.6 / 6.6 | 2.14 GiB |
| 2 | same, EXIT 0 | 144 s | 8.0 / 7.6 / 6.8 | 1.68 GiB |
| 3 | same, EXIT 0 | 174 s | 7.5 / 8.2 / 7.2 | 1.70 GiB |
| 4 (extra, after the e2e fixes) | same, EXIT 0 | 174 s | 5.5 / 4.6 / 5.1 | — |

Serial (`--no-file-parallelism`, the ci.sh form incl. its `--report-on-fatalerror` NODE_OPTIONS), final tree: 284 files / 2688 passed / 3 skipped, 0 errors, EXIT 0, 386 s (an earlier serial run on the pre-e2e-fix tree: same counts, EXIT 0, 423 s).

Smoke e2e (`playwright test`, desktop + mobile, retries 0, no
grep-invert — the Settings pair included), after fixes 7-8:

| Run | Result | Wall |
|---|---|---|
| 1 | 133 passed, 10 skipped, 0 failed, 0 flaky | 194 s |
| 2 | 133 passed, 10 skipped, 0 failed, 0 flaky | 188 s |
| 3 | 133 passed, 10 skipped, 0 failed, 0 flaky | 193 s |

A planned fourth smoke run under concurrent vitest load was skipped: the
integration story (integrate-v05) had started its own e2e on 5173 and the
port guard aborted mine rather than share its server.

The pre-fix round (same retries 0) went 1 green, then 2 reds — items 7
and 8 above, both test bugs that retries had been absorbing.

Settings pair counters across all runs are identical (desktop
inserted=1042 distinct=993; @390 inserted=1132 distinct=996), i.e. the
new assertions read deterministic DOM facts; frame gaps (report-only)
were median 16.7 ms, worst 33-100 ms.
