# WsBackfill — WebSocket live-update protocol (hub + client + React Query cache)

## The protocol in plain words

* **Server.** Every observable job mutation goes through `PublishingJobQueue`
  (`server/src/runtime/download-lane.ts:128-199`), which calls `WsHub.publish` with the fresh
  row snapshot. The hub (`server/src/api/ws/hub.ts`) gives each event the next hub-global id
  (starting at 1 for each `new WsHub()`, so a restart resets it), appends it to that job's ring
  (`ring-buffer.ts`: the last `capacity` events, entries older than 15 min swept; the highest
  evicted id becomes the *watermark*), and pushes it onto the queue of every **live** connection.
* **Hello.** A connection stays silent until its first frame, the hello
  (`hub.ts:251-283`). `answerHello` (`:354-367`) handles it in one synchronous step:
  * no cursor: replay the full buffered tail;
  * the hub never published, the cursor is past the newest id, or the cursor is below the
    watermark: send `resync`;
  * anything else: replay exactly `(cursor, newest]`.

  After that the connection goes live. Events published before the hello sit only in the
  rings, so nothing is duplicated at the seam.
* **Slow consumer (D21).** Once live, each queue holds at most `queueLimit` messages. On
  overflow the oldest messages are dropped and folded into one `gap{from,to}` marker at the
  head of the queue. A dropped `resync` is re-queued at the tail.
* **Client.** `WsBackfillController` (`web/src/state/ws-backfill.ts`) moves through
  connecting → open/backfilling → reconnecting, with capped exponential backoff. Its cursor
  (`lastEventId`) is set to every event id it receives. A `resync` or `gap` clears the cursor
  and calls `onResync` once.
* **Cache.** `useJobsFeed` (`use-jobs-feed.ts`) handles the two message kinds differently:
  * `event`: patches every `['jobs',…]` infinite query with `patchJobsPage`, an
    unconditional replace or prepend. Queries whose data is still `undefined` are skipped.
  * `resync`/`gap`: calls `invalidateQueries(['jobs'])`. React Query cancels any in-flight
    fetch, refetches, and the response **replaces** the cached pages.
* **Other refetches.** These happen independently of the WS: mutation `onSettled`
  (`DownloadsPage.tsx:132-163`), triage retry (`hooks.ts:1192`), and remounts after
  `staleTime` (15 s).

## Model and abstractions

The abstractions are stated in the header of `WsBackfill.tla`. The main ones:

* **Job state is a version counter.** `0` = no row, `1..MaxV-1` = non-terminal,
  `MaxV` = terminal, `Gone` = deleted. Every publish produces a newer snapshot.
* **Time is abstract.** Age sweeping can evict the oldest entry of any ring at any time.
* **Socket backpressure.** The socket is a nondeterministic `Pump`. TCP is a FIFO `wire`
  that is lost entirely on `Drop`.
* **REST.** There is one `['jobs']` query and one fetch slot. An invalidation cancels and
  restarts it. `ServeFetch` takes an atomic server snapshot (`list()` reads *persisted* rows)
  and `DeliverFetch` replaces the client's data.
* **Ghost variables.** They record seam errors (`badSeam`), cross-epoch cursor use
  (`badEpoch`), backfill phase tags (`badPhase`) and witness flags.

**Fix flags.** These model the fixes I propose; `FALSE` means the code as written.

| Flag | Proposed fix |
|---|---|
| `GuardFix` | Apply WS/REST snapshots only if they are newer (updatedAt/version). Keep WS snapshots that arrive before the first page. |
| `EpochFix` | The hub rejects a cursor from another hub instance: put an epoch in the id or in hello. |
| `CursorlessFix` | Answer a cursor-less hello with `resync`. |

**Environment flags.** `ProgressLag` lets the REST snapshot lag the live progress (≤1 s
coalescer). `CustomCanSend` lets an injected `canSend` refuse even the first frame. With the
default `bufferedAmount < 1 MiB`, a fresh socket always sends the first frame in
`answerHello`.

**Mutation flags.** They prove the properties have teeth. Each one removes a guard the code
relies on: `MutNoGap`, `MutNoWatermark`, `MutDropResync`, `MutLiveBeforeHello`.

## Properties

| Name | Kind | Meaning |
|---|---|---|
| `TypeOK` | invariant | types |
| `SeamExact` | invariant | With a same-epoch cursor `c`, the next applied event is exactly `c+1`: no duplicate, no reorder and no skip without a gap/resync in between. |
| `CursorEpochSound` | invariant | An event from another hub epoch is never applied on top of a cursor. |
| `PhaseTagged` | invariant | Replayed (backfill) events are reported as `backfill`, not `live`. |
| `TerminalSticky` | action | A displayed terminal job never shows a non-terminal state, even briefly. |
| `DisplayMonotone` | action | The displayed version never decreases, except for reload or removal. |
| `Converge` | liveness | `<>[](hasData ∧ disp = ver)`: the UI eventually equals the server and stays equal. |

**Fairness for every liveness check.** Weak fairness (WF) on `Reconnect`, `ServerHello`,
`Pump`, `Deliver`, `ServeFetch`, `DeliverFetch` and `Flush`. Every failure or environment
action has a finite `Max*` budget, so failures eventually stop. `Publish` is not fair: the
server may stop changing at any point, and the UI must still converge.

## How to run

```
. /workspace/.local/fmd-dev-env.sh
cd tla/WsBackfill && ./gen.sh             # regenerates every MC_*.cfg from one table
./run.sh MC_fixed_ring.cfg                # log in out/, condensed trace on stdout
node_modules/.bin/vitest run server/test/tla-repro/ws-backfill-hub.test.ts server/test/tla-repro/ws-backfill-client.test.ts
```

## RESULTS (TLC 2026.12, 2 workers)

| Config | Flags | Result | Distinct states | Time | Trace length | Finding |
|---|---|---|---|---|---|---|
| MC_fixed_ring | all fixes; 2 jobs, Cap 1, QLimit 2, 2 drops, 2 age evictions | **pass**: all invariants, TerminalSticky, DisplayMonotone, Converge | 538,558 | 267 s | – | – |
| MC_fixed | all fixes; 2 jobs, restart + recovery, drop, refetch, age | **pass**: all invariants, TerminalSticky, DisplayMonotone, Converge | 1,974,729 | 1048 s | – | – |
| MC_fixed_j1 | all fixes; 1 job, MaxV 3, 2 drops, connfail, restart, refetch, age, reload, bad hello | **pass**: all of the above | 1,736,549 | 959 s | – | – |
| MC_cansend_conv | fixes + CustomCanSend, 1 drop | **pass** Converge | 101,668 | 61 s | – | baseline for MutDropResync |
| MC_faithful | code as written, all failure budgets | TerminalSticky violated | 11,623 | 14 s | 8 | F4 |
| MC_race | code; 1 user refetch | Converge violated | 1,506 | 9 s | 18 | F1 |
| MC_race_terminal | code | TerminalSticky violated | 357 | 7 s | 9 | F4 |
| MC_race_initial | code; no failures at all | Converge violated | 553 | 7 s | 12 | F1b |
| MC_epoch | Guard + Cursorless fixes, restart | CursorEpochSound violated | 34,819 | 18 s | 13 | F2 |
| MC_epoch_conv | same | Converge violated | 69,132 | 45 s | 16 | F2 |
| MC_cursorless | Guard + Epoch fixes, drop + age | Converge violated | 1,339 | 10 s | 8 | F3 |
| MC_cursorless_restart | Guard + Epoch fixes, restart + recoverOrphans | Converge violated | 1,227 | 12 s | 8 | F3 |
| MC_lag | all fixes + ProgressLag | Converge violated | 1,802 | 8 s | 13 | F9 |
| MC_fetchfail | all fixes, 1 fetch failure | Converge violated | 1,733 | 12 s | 13 | F6 |
| MC_delete | all fixes, 1 delete from elsewhere | Converge violated | 1,642 | 10 s | 10 | F8 |
| MC_phase | all fixes, 1 drop | PhaseTagged violated | 1,613 | 10 s | 12 | F5 |
| MC_cansend | all fixes + CustomCanSend, 2 drops | SeamExact violated | 274,611 | 118 s | 15 | F7 |
| MC_mutant_nogap | MutNoGap | **violated** SeamExact (as required) | 525 | 8 s | 11 | teeth: gap marker |
| MC_mutant_nowatermark | MutNoWatermark | **violated** SeamExact | 18,254 | 25 s | 13 | teeth: watermark resync |
| MC_mutant_livebeforehello | MutLiveBeforeHello | **violated** SeamExact (duplicate at the seam) | 2,739 | 8 s | 13 | teeth: pending-window exclusion |
| MC_mutant_dropresync | MutDropResync + CustomCanSend | **violated** Converge (cansend_conv passes) | 101,712 | 54 s | 13 | teeth: resync re-emit |
| MC_witness_done | fixes | witness found: both jobs terminal and shown | 162 | 5 s | 7 | happy path |
| MC_witness_replay | fixes, 1 drop | witness: reconnect + exact backfill replay, converged | 2,208 | 6 s | 15 | happy path |
| MC_witness_gap | fixes, QLimit 1 | witness: gap → refetch → converged | 717 | 4 s | 11 | happy path |
| MC_witness_resync | fixes, drop + age | witness: resync → refetch → converged | 654 | 6 s | 9 | happy path |
| MC_witness_restart | fixes, restart | witness: restart → reconnect → converged | 577 | 7 s | 8 | happy path |

**Teeth for the fixes.** MC_race, MC_epoch_conv and MC_cursorless each turn exactly one fix
flag off, and each fails. So all three fixes are needed. Together (MC_fixed_ring and the
fixed runs) they make every property hold.

## Counterexamples against the faithful code → code scenarios

**F1: a REST refetch overwrites a newer WS patch. REAL BUG.** (MC_race)
* Code: `patchJobsPage` replaces with no `updatedAt`/version guard
  (`web/src/state/use-jobs-feed.ts:21-30`). React Query's refetch replaces the data wholesale.
* Scenario:
  1. The Downloads page shows job A `running`.
  2. The user acts on another row, and `invalidateJobs` refetches. The server serves
     `GET /api/jobs` while A is still running.
  3. A finishes. The WS `done` event arrives first and the row shows done.
  4. The HTTP response lands and A shows `running` again.
  5. A is terminal, so no further event ever arrives. The UI shows "running" until the next
     resync or manual refetch, which breaks Converge.
* A second source makes it worse: `list()` returns *persisted* progress, which lags the live
  coalesced progress by up to 1 s (`download-lane.ts:328-381`, compare `updateProgress` at
  `:189-199`). So even a fetch served after the event can be older.
* Reproduced by `server/test/tla-repro/ws-backfill-client.test.ts` › "refetch-vs-patch".

**F1b: an event that arrives before the first page is dropped. REAL BUG.** (MC_race_initial)
* Code: `setQueriesData(... data === undefined ? data : …)` (`use-jobs-feed.ts:441-445`).
* Scenario:
  1. On page load the GET is served (A running).
  2. A completes. The WS `done` event (live, or from the full-tail replay) arrives before the
     GET response. It is discarded, but the cursor still advances.
  3. The stale page is then displayed forever.
* No failure is needed at all.
* Reproduced by the client test › "initial load".

**F2: no hub epoch, so a cursor from before a restart aliases new ids. REAL BUG.**
(MC_epoch, MC_epoch_conv)
* Code: `planReplay` (`hub.ts:389-394`) only resyncs when `cursor > newest`. A new
  `new WsHub()` (`runtime/assembly.ts:671`) restarts ids at 1 and has no epoch.
* Docs disagree: `hub.ts:23` and `contract/schemas.ts:302` say a previous-epoch cursor gets a
  resync.
* Scenario:
  1. The client saw ids 1..L, then the server restarted.
  2. Before the client's backoff (up to 15 s) fires, the new process publishes at least L
     events (boot recovery plus the download lane claiming jobs).
  3. The hello carries `L`, and the hub replays `(L, newest]` of the *new* epoch. New-epoch
     events 1..L are silently skipped: no resync, no refetch, and those jobs stay stale.
* Reproduced by `server/test/tla-repro/ws-backfill-hub.test.ts` › F2.

**F3: a cursor-less (re)connect never resyncs. REAL BUG.** (MC_cursorless, MC_cursorless_restart)
* Code: `planReplay` returns the tail for `lastEventId === undefined` with no check of the
  watermark or epoch (`hub.ts:386-388`). The client sends no cursor after every gap/resync
  until it receives the next event, and also after a page load on which no event has arrived
  yet (`ws-backfill.ts:171-174, 215`).
* Scenario A: the cursor was cleared by a resync, or the page is idle. The laptop sleeps for
  more than 15 min. A job finishes and its ring is age-swept. On wake the hello has no cursor,
  the tail is empty, and no resync is sent, so the job shows running forever.
* Scenario B: the client has no cursor. The server restarts, and `recoverOrphans` rewrites
  running rows without publishing (`queue.ts:434, 668-672`). Shutdown-time transitions after
  the sockets closed are also lost. The client never refetches.
* About the trace: MC_cursorless itself evicts *during the first page load*. That timing is
  unrealistic for a 15-min age sweep, so treat it as an artifact. The reconnect paths
  (A and B) are real.
* Reproduced by the hub test › F3. That test shows the watermark is 2 and no frames are sent.

**F4: the full-tail replay rewinds the display. REAL BUG, low severity.** (MC_faithful, MC_race_terminal)
* Scenario: on a cursor-less hello the hub replays every buffered event per job, oldest
  first. If the REST page already shows A `done`, the replay sets A to queued, then running,
  then done, one task per frame. A terminal row briefly shows non-terminal (TerminalSticky).
  It converges at the end.
* Same root cause as F1: there is no version guard.

**F5: backfill replays are tagged `live`. REAL BUG.** (MC_phase)
* Code: `handleMessage` sets the status to `open` *before* calling `onEvent`
  (`ws-backfill.ts:194-196`). `use-jobs-feed.ts:448` then reads `controller.status ===
  'backfilling'`, which is never true. The cursor-less full tail is tagged `live` too.
* Effect: every replayed `done` fires the "Downloaded: …" toast and the nav completion dot
  (`jobs-activity.tsx:561-576`). This includes the tail replayed on every page load for jobs
  that finished in the last 15 min (deduped by `id:updatedAt` within one session only).
* Reproduced by the client test › F5.

**F6: a refetch that fails has no recovery. REAL, unhandled failure mode.** (MC_fetchfail)
* Code: after `retry: 2` (`main.tsx:24`) the query errors and keeps its old data. Nothing on
  the WS side retries it: reconnects do not invalidate, and `onResync` already fired once.
* Scenario A: if the *initial* GET fails, the data stays `undefined`, and every WS event is
  dropped (F1b). The nav badge's activity query has no retry affordance. Downloads shows an
  `ErrorBanner` (`DownloadsPage.tsx:192`).
* Scenario B: if a gap/resync-triggered refetch fails (for example the server is briefly
  503), the missed window is never recovered.
* React Query's `refetchOnReconnect` only reacts to the browser `online` event.

**F7: a dropped `resync` is re-emitted behind newer events. REAL in hub code, latent in
production.** (MC_cansend)
* Code: `dropOldest` pushes the lost `resync` at the queue *tail* (`hub.ts:482-485`), behind
  events that are newer than the hole.
* Scenario:
  1. A reconnect with an evicted cursor gets `resync`, but the reader is backpressured.
  2. Two events are published. The queue becomes `[ev3, resync, ev4]`.
  3. The client applies `ev3`, which sets its cursor to 3.
  4. The connection resets before `resync` arrives.
  5. The next hello `3` is ≥ the watermark, so the hub replays exactly from 3. A's evicted
     snapshot is silently lost, and SeamExact is violated.
* When it can happen: only if the first frame of `answerHello` cannot be sent. With the
  production default `canSend` (`bufferedAmount < 1 MiB`, `hub.ts:495`) on a fresh socket it
  always is sent, so production is not affected. It is reachable through the documented
  `canSend` seam (proxy-layer policies).
* Reproduced by the hub test › F7.
* Fix: emit the re-queued resync at the queue head, or replace the dropped range with a gap.

**F8: deletes are never published. REAL design gap, documented in code.** (MC_delete)
* Code: `PublishingJobQueue.remove` is deliberately silent (`download-lane.ts:176-183`).
  `pruneRetention` (`assembly.ts:895-902`) is also silent.
* Effect: rows deleted from another tab or API client, or pruned by retention, stay in every
  other live client until it refetches.

**F9: a resync/gap refetch reads lagging persisted progress. REAL, low severity.** (MC_lag)
* This one survives all three fixes.
* Code: `list()` serves `toJobRecord(row)` with the persisted progress. It does not overlay
  `progressOf` (`download-lane.ts:328-381` vs `:189-199`).
* Scenario: after a resync or gap, the WS events that carried the newer progress were not
  delivered, and REST returns progress up to 1 s old. The UI shows stale progress until the
  job's next progress event, or forever if the job stalls.
* Fix: overlay `progressOf` in `list()` and `get()`. Terminal transitions already carry the
  coalesced snapshot atomically (`queue.ts:536-541`), so terminal rows are unaffected.

No counterexample in this model is a pure modelling artifact. The traces that contain an
unrealistic step are noted under F3 and F7.

## COVERAGE MATRIX

| Failure mode / path (specialised) | Modelled by (action) | Properties exercised | Result |
|---|---|---|---|
| HAPPY: job created → running → done, displayed | Publish, Deliver, ServeFetch/DeliverFetch | witness_done (7), Converge | reachable; Converge holds (fixed) |
| HAPPY: reconnect with cursor → exact backfill | Drop, Reconnect, ServerHello (Build) | witness_replay (15), SeamExact | reachable; holds |
| HAPPY: slow consumer → gap → refetch → converge | Publish/Enqueue/DropOldest, Deliver(gap) | witness_gap (11), SeamExact, Converge | reachable; holds |
| HAPPY: evicted window → resync → refetch | AgeEvict, ring capacity, ServerHello | witness_resync (9), Converge | reachable; holds |
| HAPPY: server restart → reconnect → converge | Restart, Reconnect | witness_restart (8), Converge | reachable; holds only with EpochFix (F2) |
| Server crash / SIGTERM at any step boundary (incl. hello-pending, mid-backfill, mid-fetch) | Restart (enabled in every state) | all | F2, F3 |
| Boot recovery rewrites running rows silently | Restart(bumped, RecoverBump) | Converge | F3B; fixed by CursorlessFix + EpochFix |
| Crash between DB commit and publish | Restart(bumped): a silent new version | Converge | same as above |
| Crash losing coalesced progress | abstracted: recovery rewrites the row (newer updatedAt); SIGTERM flushes (queue.ts:693-695) | – | covered by RecoverBump |
| WS connection reset / proxy timeout at any time | Drop | SeamExact, Converge | holds (fixed); F7 with CustomCanSend |
| Connect failure (DNS, refused, timeout) + backoff | ConnFail | Converge | holds; retries are unbounded with a capped delay, so no exhaustion |
| Backoff exhaustion | – | – | N/A: the controller never gives up (`ws-backfill.ts:178-187`) |
| Slow/stalled reader, queue overflow (D21) | Pump nondeterminism, Enqueue/DropOldest, QLimit | SeamExact, Converge | holds; MutNoGap shows teeth |
| Ring capacity eviction | Publish (Cap) | SeamExact | holds; MutNoWatermark shows teeth |
| Ring age eviction (15 min) | AgeEvict | Converge | F3 (cursor-less); holds with a cursor |
| Events while disconnected / reconnecting / mid-backfill | Publish enabled in every state | SeamExact, Converge | holds (fixed) |
| Events in the hello-not-yet-answered window | Publish with sub = pending | SeamExact | holds; MutLiveBeforeHello shows teeth |
| Dropped resync marker | DropOldest (resyncLost) | Converge | holds; MutDropResync shows teeth; ordering issue F7 |
| Malformed/garbled hello | BadHello (hub.ts:259-273 → resync) | Converge | holds |
| Malformed/truncated server frame | – | – | N/A: the server zod-parses every frame before send (hub.ts:428); WS framing plus TCP deliver whole frames or close the socket (= Drop); the client would ignore it (`parseServerMessage` → null) |
| Duplicate / reordered WS frames | – | SeamExact | N/A inside one connection (TCP FIFO); stale-socket frames are ignored by the `this.socket !== socket` guard (ws-backfill.ts:149,158,163) |
| Duplicate hello | – | – | N/A: the client sends one per open; the hub ignores re-hellos (hub.ts:278-281) |
| REST 4xx/429/5xx/timeout/hang/truncated JSON | FetchFail (after React Query retry:2) | Converge | F6 |
| REST response reordering (two fetches) | one fetch slot; invalidate cancels | Converge | N/A as reordering (React Query discards cancelled responses); stale overwrite is F1 |
| REST snapshot older than a WS patch | ServeFetch … Deliver … DeliverFetch | Converge, TerminalSticky | F1, F1b |
| REST snapshot with lagging progress | ProgressLag, Flush | Converge | F9 |
| User cancel / pause / resume / retry / redownload at any point | Publish (all go through PublishingJobQueue) | all | holds (fixed) |
| Mutation-triggered refetches (concurrent API calls) | UserRefetch | Converge | F1 |
| Delete from another tab / API, retention prune | DeleteJob | Converge | F8 |
| Browser reload / tab restore | Reload | Converge, DisplayMonotone (reload excluded) | holds |
| Server state change without a publish (publish throws after commit) | covered by Restart(bumped) / DeleteJob semantics | Converge | same class as F3/F8; UNCONFIRMED whether `JobSchema.parse` can throw in practice |
| Storage full / EACCES / fsync / rename | – | – | N/A: a failing SQLite write throws before publish, so state and stream stay consistent; file-level storage is outside this protocol |
| Anti-bot / upstream data | – | – | N/A: no upstream site is involved in the WS/REST job feed |
| Multiple tabs | – | – | out of scope (each tab is an independent client; see F8 for cross-tab deletes) |
| Pagination drift (>20 rows, filters) | – | – | out of scope (one page); `patchJobsPage` prepends unknown ids to every filtered query (by design, "healed by resync") |

**Liveness assumptions.** `Converge` assumes:
* weak fairness on `Reconnect`, `ServerHello`, `Pump` (the reader eventually reads),
  `Deliver`, `ServeFetch`, `DeliverFetch` and `Flush` (the coalescer flushes within 1 s);
* finite budgets for Drop, ConnFail, Restart, AgeEvict, BadHello, UserRefetch, Reload,
  FetchFail and DeleteJob;
* that `Publish` need not be fair.

The happy-path liveness is the same `Converge` checked on the fixed configs.
