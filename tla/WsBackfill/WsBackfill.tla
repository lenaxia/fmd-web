----------------------------- MODULE WsBackfill -----------------------------
(***************************************************************************)
(* fmd-web WebSocket live-update protocol: server hub (D19 backfill +      *)
(* D21 slow-consumer policy) + browser WsBackfillController + the React   *)
(* Query ['jobs',...] cache that WS events PATCH and REST refetches        *)
(* REPLACE.                                                                *)
(*                                                                         *)
(* Code modelled (paths relative to /workspace/fmd-web):                  *)
(*   server/src/api/ws/hub.ts, ring-buffer.ts, attach.ts                   *)
(*   server/src/runtime/download-lane.ts  (PublishingJobQueue, list())     *)
(*   server/src/jobs/queue/queue.ts (recoverOrphans, coalesced progress)   *)
(*   web/src/state/ws-backfill.ts, use-jobs-feed.ts, jobs-activity.tsx     *)
(*   web/src/api/hooks.ts (useJobsList), web/src/main.tsx (retry: 2)       *)
(*                                                                         *)
(* ABSTRACTIONS (and why they are sound for the properties checked)        *)
(*  - A job's observable state is a VERSION counter ver[j] in 0..MaxV:     *)
(*    0 = row does not exist yet, 1..MaxV-1 = non-terminal snapshots       *)
(*    (queued/running/progress/retry), MaxV = terminal (done/failed/       *)
(*    cancelled), Gone = row deleted.  Every server mutation that the      *)
(*    PublishingJobQueue publishes produces a strictly newer snapshot      *)
(*    (updatedAt / progress), so "older/newer" is the version order.  The  *)
(*    payload contents are irrelevant to loss/ordering/staleness.          *)
(*  - Time is abstract.  The 15-min age sweep (ring-buffer.ts:sweep) is    *)
(*    AgeEvict: drop the oldest entry of ANY ring at ANY time (an over-    *)
(*    approximation of time-ordered sweeping). Backoff delays are          *)
(*    abstract (Reconnect is merely enabled).                              *)
(*  - The transport socket (bufferedAmount / canSend) is the nondet. Pump  *)
(*    step: the hub queue drains to the wire whenever the reader reads.    *)
(*    TCP inside one connection = FIFO `wire`, lost entirely on Drop.      *)
(*  - ONE ['jobs',...] infinite query, one page holding every job (page    *)
(*    size / pagination drift is out of scope).  All ['jobs'] queries are  *)
(*    patched identically (setQueriesData) and refetched identically.      *)
(*  - React Query: invalidateQueries cancels an in-flight fetch and starts *)
(*    a new one (cancelRefetch default) - so one `fetch` slot; a cancelled *)
(*    response is discarded.  A REST GET is served atomically on the       *)
(*    single-threaded server (ServeFetch takes the snapshot) and lands     *)
(*    later (DeliverFetch), wholly REPLACING the cached data.              *)
(*  - Hub publish, hello answering, pump, client onmessage and fetch       *)
(*    resolution are each one atomic JS task (single-threaded runtimes).   *)
(*  - Only job events are modelled; `sync` frames share the id space and   *)
(*    the client cursor discipline (ws-backfill.ts:199-206) identically.   *)
(*                                                                         *)
(* Fix flags (FALSE = the code as written):                                *)
(*   GuardFix        client applies a snapshot only if newer (updatedAt),  *)
(*                   also merging WS snapshots seen before data existed,  *)
(*                   and keeps rows a stale refetch omits                  *)
(*   EpochFix        hub rejects (resync) a cursor from another hub epoch  *)
(*   CursorlessFix   hub answers a cursor-less hello with resync           *)
(* Mutation flags (TRUE removes a guard the code relies on):               *)
(*   MutNoGap, MutNoWatermark, MutDropResync, MutLiveBeforeHello           *)
(***************************************************************************)
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS Jobs, MaxV, Cap, QLimit,
          MaxDrops, MaxConnFail, MaxRestarts, MaxRefetch, MaxAgeEvict,
          MaxFetchFail, MaxDelete, MaxReload, MaxBadHello,
          RecoverBump, ProgressLag, CustomCanSend,
          GuardFix, EpochFix, CursorlessFix,
          MutNoGap, MutNoWatermark, MutDropResync, MutLiveBeforeHello

Gone == MaxV + 1
Terminal == MaxV
VerVals == 0..Gone
MaxId == Cardinality(Jobs) * (MaxV + 1)
Max(S) == CHOOSE x \in S : \A y \in S : y <= x
Min(S) == CHOOSE x \in S : \A y \in S : x <= y
Max2(a, b) == IF a >= b THEN a ELSE b

NoJob == "none"
EvMsg(id, j, v, ep, bf) == [t |-> "ev", id |-> id, j |-> j, v |-> v, ep |-> ep, bf |-> bf, from |-> 0, to |-> 0]
GapMsg(f, t2) == [t |-> "gap", id |-> 0, j |-> NoJob, v |-> 0, ep |-> 0, bf |-> FALSE, from |-> f, to |-> t2]
ResyncMsg == [t |-> "resync", id |-> 0, j |-> NoJob, v |-> 0, ep |-> 0, bf |-> FALSE, from |-> 0, to |-> 0]

VARIABLES
  \* --- server (DB survives restarts) ---
  ver,        \* job -> live server version (queue row + live progress)
  persisted,  \* job -> version visible to REST list() (coalesced progress may lag)
  \* --- hub instance (lost on restart) ---
  epoch, nextId, ring, wm,
  sub,        \* "none" | "pending" (connected, hello unanswered) | "live"
  squeue,     \* per-connection outbound queue (D21)
  wire,       \* in-flight frames server -> client (TCP, FIFO)
  hello,      \* [c, ep] hello in flight client -> server, or NoHello
  \* --- client ---
  cst,        \* "connecting" | "open" | "backfilling" | "reconnecting"
  cursor,     \* lastEventId (0 = undefined)
  curEp,      \* GHOST: hub epoch that issued `cursor`
  hasData,    \* query data defined (setQueriesData skips undefined data)
  disp,       \* job -> displayed version (0 = not shown)
  fetch,      \* [st: "idle"|"req"|"resp", snap]
  \* --- budgets / ghosts ---
  budget, badSeam, badEpoch, badPhase, seen

NoHello == [c |-> 0, ep |-> 0, none |-> TRUE]

vars == <<ver, persisted, epoch, nextId, ring, wm, sub, squeue, wire, hello,
          cst, cursor, curEp, hasData, disp, fetch, budget, badSeam, badEpoch,
          badPhase, seen>>

Zero == [j \in Jobs |-> 0]

Init ==
  /\ ver = Zero /\ persisted = Zero
  /\ epoch = 1 /\ nextId = 1 /\ ring = [j \in Jobs |-> <<>>] /\ wm = 0
  /\ sub = "none" /\ squeue = <<>> /\ wire = <<>> /\ hello = NoHello
  /\ cst = "connecting" /\ cursor = 0 /\ curEp = 0
  /\ hasData = FALSE /\ disp = Zero
  \* useInfiniteQuery mounts and fetches immediately (jobs-activity.tsx:586)
  /\ fetch = [st |-> "req", snap |-> Zero]
  /\ budget = [drop |-> 0, connfail |-> 0, restart |-> 0, refetch |-> 0, age |-> 0,
               fetchfail |-> 0, delete |-> 0, reload |-> 0, badhello |-> 0]
  /\ badSeam = FALSE /\ badEpoch = FALSE /\ badPhase = FALSE
  /\ seen = [gap |-> FALSE, resync |-> FALSE, replay |-> FALSE, restartConv |-> FALSE]

Use(k) == budget' = [budget EXCEPT ![k] = @ + 1]

-----------------------------------------------------------------------------
(* D21 enqueue: hub.ts:424-439 + dropOldest hub.ts:450-487                *)
DropOldest(q) ==
  LET k == Len(q) - QLimit + 1
      dropped == SubSeq(q, 1, k)
      rest == SubSeq(q, k + 1, Len(q))
      dIdx == {i \in 1..k : dropped[i].t # "resync"}
      lows == {IF dropped[i].t = "ev" THEN dropped[i].id ELSE dropped[i].from : i \in dIdx}
      highs == {IF dropped[i].t = "ev" THEN dropped[i].id ELSE dropped[i].to : i \in dIdx}
      resyncLost == \E i \in 1..k : dropped[i].t = "resync"
      gIdx == {i \in 1..Len(rest) : rest[i].t = "gap"}
      withGap ==
        IF dIdx = {} \/ MutNoGap THEN rest
        ELSE IF gIdx # {}
             THEN LET g == Min(gIdx) IN
                  [rest EXCEPT ![g].from = Min({@} \cup lows), ![g].to = Max({@} \cup highs)]
             ELSE <<GapMsg(Min(lows), Max(highs))>> \o rest
  IN IF resyncLost /\ ~MutDropResync THEN Append(withGap, ResyncMsg) ELSE withGap

Enqueue(q, bounded, m) ==
  IF bounded /\ Len(q) >= QLimit THEN Append(DropOldest(q), m) ELSE Append(q, m)

(* hub.ts:378-395 planReplay: every buffered event with id > c, id order *)
AllEntries == UNION {{ring[j][i] : i \in 1..Len(ring[j])} : j \in Jobs}
RECURSIVE Build(_, _)
Build(k, c) ==
  IF k <= c THEN <<>>
  ELSE LET rest == Build(k - 1, c) IN
       IF \E e \in AllEntries : e.id = k
       THEN Append(rest, [CHOOSE e \in AllEntries : e.id = k EXCEPT !.bf = TRUE])
       ELSE rest

-----------------------------------------------------------------------------
(* Server-side job mutation published by PublishingJobQueue               *)
(* (download-lane.ts:128-199: enqueue/claim/transition/cancel/resume/hold/ *)
(* updateProgress) -> hub.publish (hub.ts:176-187, 210-227).  Covers user  *)
(* cancel/pause/resume/retry at any interleaving point too.               *)
Publish(j) ==
  /\ ver[j] < MaxV
  /\ LET v == ver[j] + 1
         m == EvMsg(nextId, j, v, epoch, FALSE)
         r == Append(ring[j], m)
         evict == Len(r) > Cap                       \* ring-buffer.ts:603-608
         r2 == IF evict THEN Tail(r) ELSE r
     IN /\ ver' = [ver EXCEPT ![j] = v]
        \* terminal transitions carry coalesced progress atomically
        \* (queue.ts:536-541); a progress-only publish may lag in the DB
        /\ IF ProgressLag /\ v < Terminal /\ ver[j] > 0
           THEN persisted' \in {[persisted EXCEPT ![j] = v], persisted}
           ELSE persisted' = [persisted EXCEPT ![j] = v]
        /\ ring' = [ring EXCEPT ![j] = r2]
        /\ wm' = IF evict THEN Max2(wm, r[1].id) ELSE wm
        /\ nextId' = nextId + 1
        /\ squeue' = IF sub = "live" THEN Enqueue(squeue, TRUE, m)
                     ELSE IF sub = "pending" /\ MutLiveBeforeHello THEN Append(squeue, m)
                     ELSE squeue
  /\ UNCHANGED <<epoch, sub, wire, hello, cst, cursor, curEp, hasData, disp, fetch,
                 budget, badSeam, badEpoch, badPhase, seen>>

(* Coalescer flush (coalesce.ts, <=1/s/job)                               *)
Flush(j) ==
  /\ ProgressLag /\ persisted[j] # ver[j]
  /\ persisted' = [persisted EXCEPT ![j] = ver[j]]
  /\ UNCHANGED <<ver, epoch, nextId, ring, wm, sub, squeue, wire, hello, cst, cursor,
                 curEp, hasData, disp, fetch, budget, badSeam, badEpoch, badPhase, seen>>

(* DELETE /api/jobs/:id from another tab/API client, or pruneRetention:   *)
(* PublishingJobQueue.remove is deliberately NOT published (:176-183).     *)
DeleteJob(j) ==
  /\ budget.delete < MaxDelete /\ ver[j] \in 1..MaxV
  /\ ver' = [ver EXCEPT ![j] = Gone] /\ persisted' = [persisted EXCEPT ![j] = Gone]
  /\ Use("delete")
  /\ UNCHANGED <<epoch, nextId, ring, wm, sub, squeue, wire, hello, cst, cursor, curEp,
                 hasData, disp, fetch, badSeam, badEpoch, badPhase, seen>>

(* Age sweep (ring-buffer.ts:616-628, hub.ts:397-406, 250 ms tick)        *)
AgeEvict(j) ==
  /\ budget.age < MaxAgeEvict /\ ring[j] # <<>>
  /\ ring' = [ring EXCEPT ![j] = Tail(@)]
  /\ wm' = Max2(wm, ring[j][1].id)
  /\ Use("age")
  /\ UNCHANGED <<ver, persisted, epoch, nextId, sub, squeue, wire, hello, cst, cursor,
                 curEp, hasData, disp, fetch, badSeam, badEpoch, badPhase, seen>>

(* Server crash/SIGTERM at any step boundary + reboot: new WsHub()         *)
(* (assembly.ts:671) => nextId=1, empty rings, watermark 0; sockets die.   *)
(* SIGTERM flushes coalesced progress (queue.ts:693-695); a crash loses     *)
(* it.  Boot runs recoverOrphans (queue.ts:434, 668) which rewrites        *)
(* running rows WITHOUT publishing (RecoverBump: silent new version).      *)
Restart ==
  /\ budget.restart < MaxRestarts
  /\ \E bumped \in SUBSET {j \in Jobs : ver[j] \in 1..(MaxV - 2)} :
       /\ (bumped # {}) => RecoverBump
       /\ ver' = [j \in Jobs |-> IF j \in bumped THEN ver[j] + 1 ELSE ver[j]]
       /\ persisted' = ver'
  /\ epoch' = epoch + 1 /\ nextId' = 1 /\ ring' = [j \in Jobs |-> <<>>] /\ wm' = 0
  /\ sub' = "none" /\ squeue' = <<>> /\ wire' = <<>> /\ hello' = NoHello
  /\ cst' = IF cst \in {"open", "backfilling"} THEN "reconnecting" ELSE cst
  /\ Use("restart")
  /\ UNCHANGED <<cursor, curEp, hasData, disp, fetch, badSeam, badEpoch, badPhase, seen>>

-----------------------------------------------------------------------------
(* Client connect + onopen -> sendHello (ws-backfill.ts:143-176) and the   *)
(* hub side connect (hub.ts:231-244, attach.ts:721-732).                   *)
Reconnect ==
  /\ cst \in {"connecting", "reconnecting"}
  /\ cst' = IF cursor # 0 THEN "backfilling" ELSE "open"
  /\ sub' = "pending"
  /\ hello' = [c |-> cursor, ep |-> curEp, none |-> FALSE]
  /\ UNCHANGED <<ver, persisted, epoch, nextId, ring, wm, squeue, wire, cursor, curEp,
                 hasData, disp, fetch, budget, badSeam, badEpoch, badPhase, seen>>

(* Connect attempt fails (DNS/refused/timeout) -> onclose -> backoff       *)
(* (ws-backfill.ts:157-161, 178-187).  Retries are unbounded (capped).     *)
ConnFail ==
  /\ cst \in {"connecting", "reconnecting"} /\ budget.connfail < MaxConnFail
  /\ cst' = "reconnecting" /\ Use("connfail")
  /\ UNCHANGED <<ver, persisted, epoch, nextId, ring, wm, sub, squeue, wire, hello,
                 cursor, curEp, hasData, disp, fetch, badSeam, badEpoch, badPhase, seen>>

(* Connection reset / proxy timeout / network flap at ANY moment,          *)
(* including the hello-unanswered window and mid-backfill: both onClose    *)
(* (hub.ts:286-294) and client onclose -> scheduleReconnect.               *)
Drop ==
  /\ cst \in {"open", "backfilling"} /\ budget.drop < MaxDrops
  /\ sub' = "none" /\ squeue' = <<>> /\ wire' = <<>> /\ hello' = NoHello
  /\ cst' = "reconnecting" /\ Use("drop")
  /\ UNCHANGED <<ver, persisted, epoch, nextId, ring, wm, cursor, curEp, hasData, disp,
                 fetch, badSeam, badEpoch, badPhase, seen>>

(* hub.ts:251-283 onMessage -> answerHello (hub.ts:354-367).  A malformed  *)
(* first frame answers resync (hub.ts:259-273): BadHello.                  *)
ServerHello ==
  /\ sub = "pending" /\ ~hello.none
  /\ LET c == hello.c
         newest == nextId - 1
         resync ==
           IF c = 0 THEN CursorlessFix
           ELSE \/ newest = 0 \/ c > newest
                \/ (c < wm /\ ~MutNoWatermark)
                \/ (EpochFix /\ hello.ep # epoch)
         msgs == IF resync THEN <<ResyncMsg>> ELSE Build(newest, c)
     \* answerHello pumps synchronously (hub.ts:364-366, 410): with the default
     \* canSend (bufferedAmount < 1 MiB, hub.ts:495) a FRESH socket accepts at
     \* least the first frame.  CustomCanSend: an injected canSend may refuse.
     IN IF CustomCanSend \/ msgs = <<>>
        THEN /\ squeue' = squeue \o msgs           \* unbounded while !bounded
             /\ UNCHANGED wire
        ELSE /\ wire' = Append(wire, Head(msgs))
             /\ squeue' = squeue \o Tail(msgs)
  /\ sub' = "live" /\ hello' = NoHello
  /\ UNCHANGED <<ver, persisted, epoch, nextId, ring, wm, cst, cursor, curEp,
                 hasData, disp, fetch, budget, badSeam, badEpoch, badPhase, seen>>

BadHello ==
  /\ sub = "pending" /\ ~hello.none /\ budget.badhello < MaxBadHello
  /\ squeue' = Append(squeue, ResyncMsg) /\ sub' = "live" /\ hello' = NoHello
  /\ Use("badhello")
  /\ UNCHANGED <<ver, persisted, epoch, nextId, ring, wm, wire, cst, cursor, curEp,
                 hasData, disp, fetch, badSeam, badEpoch, badPhase, seen>>

(* hub.ts:494-509 pump (socket accepts bytes)                              *)
Pump ==
  /\ sub # "none" /\ squeue # <<>>
  /\ wire' = Append(wire, Head(squeue)) /\ squeue' = Tail(squeue)
  /\ UNCHANGED <<ver, persisted, epoch, nextId, ring, wm, sub, hello, cst, cursor, curEp,
                 hasData, disp, fetch, budget, badSeam, badEpoch, badPhase, seen>>

Apply(old, v) == IF GuardFix /\ old # Gone /\ v < old THEN old ELSE v
Converged == hasData /\ \A j \in Jobs : disp[j] = (IF ver[j] = Gone THEN 0 ELSE ver[j])

(* Client onmessage -> handleMessage (ws-backfill.ts:189-227) ->          *)
(* onEvent: setQueriesData patch (use-jobs-feed.ts:438-455, patchJobsPage  *)
(* :21-30 unconditional replace) / onResync: invalidateQueries (:456-465). *)
Deliver ==
  /\ cst \in {"open", "backfilling"} /\ wire # <<>>
  /\ LET m == Head(wire) IN
     /\ wire' = Tail(wire)
     /\ cst' = "open"                       \* backfilling -> open (:194, :212)
     /\ IF m.t = "ev"
        THEN /\ cursor' = m.id /\ curEp' = m.ep
             /\ badEpoch' = (badEpoch \/ (cursor # 0 /\ m.ep # curEp))
             /\ badSeam' = (badSeam \/ (cursor # 0 /\ m.ep = curEp /\ m.id # cursor + 1))
             \* phase tag is read AFTER status was set to open (:448 vs :194)
             /\ badPhase' = (badPhase \/ m.bf)
             \* code: setQueriesData skips undefined data (use-jobs-feed.ts:441-445);
             \* GuardFix also keeps an overlay of WS snapshots while data is undefined
             /\ disp' = IF hasData \/ GuardFix THEN [disp EXCEPT ![m.j] = Apply(@, m.v)] ELSE disp
             /\ seen' = [seen EXCEPT !.replay = (@ \/ (m.bf /\ cursor # 0))]
             /\ UNCHANGED fetch
        ELSE /\ cursor' = 0 /\ curEp' = 0
             /\ fetch' = [st |-> "req", snap |-> Zero]   \* cancel + refetch
             /\ seen' = [seen EXCEPT !.gap = (@ \/ m.t = "gap"),
                                     !.resync = (@ \/ m.t = "resync")]
             /\ UNCHANGED <<disp, badSeam, badEpoch, badPhase>>
  /\ UNCHANGED <<ver, persisted, epoch, nextId, ring, wm, sub, squeue, hello, hasData, budget>>

-----------------------------------------------------------------------------
(* REST GET /api/jobs (download-lane.ts:328-381 list(): persisted rows,   *)
(* no live-progress overlay) served atomically on the server.             *)
ServeFetch ==
  /\ fetch.st = "req"
  /\ fetch' = [st |-> "resp", snap |-> [j \in Jobs |-> IF persisted[j] = Gone THEN 0 ELSE persisted[j]]]
  /\ UNCHANGED <<ver, persisted, epoch, nextId, ring, wm, sub, squeue, wire, hello, cst,
                 cursor, curEp, hasData, disp, budget, badSeam, badEpoch, badPhase, seen>>

(* Response resolves: React Query REPLACES the query data.                 *)
DeliverFetch ==
  /\ fetch.st = "resp"
  /\ hasData' = TRUE
  /\ disp' = IF GuardFix
             THEN [j \in Jobs |-> IF fetch.snap[j] = 0 THEN disp[j] ELSE Apply(disp[j], fetch.snap[j])]
             ELSE fetch.snap
  /\ fetch' = [st |-> "idle", snap |-> Zero]
  /\ seen' = [seen EXCEPT !.restartConv = (@ \/ budget.restart > 0)]
  /\ UNCHANGED <<ver, persisted, epoch, nextId, ring, wm, sub, squeue, wire, hello, cst,
                 cursor, curEp, budget, badSeam, badEpoch, badPhase>>

(* 5xx / 429 / reset / timeout / hang / truncated JSON body: React Query    *)
(* retries 2x (main.tsx:24) then the query errors, data KEPT, no further   *)
(* refetch until the next invalidation.  Modelled as the whole retry budget *)
(* exhausted.                                                              *)
FetchFail ==
  /\ fetch.st \in {"req", "resp"} /\ budget.fetchfail < MaxFetchFail
  /\ fetch' = [st |-> "idle", snap |-> Zero] /\ Use("fetchfail")
  /\ UNCHANGED <<ver, persisted, epoch, nextId, ring, wm, sub, squeue, wire, hello, cst,
                 cursor, curEp, hasData, disp, badSeam, badEpoch, badPhase, seen>>

(* Non-WS refetch triggers: mutation onSettled invalidateJobs             *)
(* (DownloadsPage.tsx:132-163), useTriageRetry (hooks.ts:1192), stale      *)
(* refetchOnMount after 15 s (main.tsx:25) - at any interleaving point.    *)
UserRefetch ==
  /\ budget.refetch < MaxRefetch /\ hasData
  /\ fetch' = [st |-> "req", snap |-> Zero] /\ Use("refetch")
  /\ UNCHANGED <<ver, persisted, epoch, nextId, ring, wm, sub, squeue, wire, hello, cst,
                 cursor, curEp, hasData, disp, badSeam, badEpoch, badPhase, seen>>

(* Browser reload / tab restore: in-memory caches + cursor are lost.       *)
Reload ==
  /\ budget.reload < MaxReload
  /\ sub' = "none" /\ squeue' = <<>> /\ wire' = <<>> /\ hello' = NoHello
  /\ cst' = "connecting" /\ cursor' = 0 /\ curEp' = 0 /\ hasData' = FALSE /\ disp' = Zero
  /\ fetch' = [st |-> "req", snap |-> Zero] /\ Use("reload")
  /\ UNCHANGED <<ver, persisted, epoch, nextId, ring, wm, badSeam, badEpoch, badPhase, seen>>

Env ==
  \/ \E j \in Jobs : Publish(j) \/ Flush(j) \/ DeleteJob(j) \/ AgeEvict(j)
  \/ Restart \/ ConnFail \/ Drop \/ BadHello \/ FetchFail \/ UserRefetch \/ Reload

Sys == Reconnect \/ ServerHello \/ Pump \/ Deliver \/ ServeFetch \/ DeliverFetch

Next == Env \/ Sys

Fairness ==
  /\ WF_vars(Reconnect) /\ WF_vars(ServerHello) /\ WF_vars(Pump)
  /\ WF_vars(Deliver) /\ WF_vars(ServeFetch) /\ WF_vars(DeliverFetch)
  /\ \A j \in Jobs : WF_vars(Flush(j))

Spec == Init /\ [][Next]_vars /\ Fairness

-----------------------------------------------------------------------------
TypeOK ==
  /\ ver \in [Jobs -> VerVals] /\ persisted \in [Jobs -> VerVals]
  /\ disp \in [Jobs -> VerVals] /\ nextId \in 1..(MaxId + 1)
  /\ cst \in {"connecting", "open", "backfilling", "reconnecting"}
  /\ sub \in {"none", "pending", "live"} /\ fetch.st \in {"idle", "req", "resp"}

(* SAFETY *)
SeamExact == ~badSeam          \* same-epoch cursor c: next event is exactly c+1
CursorEpochSound == ~badEpoch  \* never apply an other-epoch event on a cursor
PhaseTagged == ~badPhase       \* replayed events are tagged 'backfill'
\* a displayed terminal job never shows non-terminal again (transient included)
TerminalSticky == [][\A j \in Jobs : disp[j] = Terminal => disp'[j] \in {Terminal, 0}]_vars
\* displayed state never goes backwards (transient included)
DisplayMonotone == [][\A j \in Jobs : (disp[j] # 0 /\ disp'[j] # 0) => disp'[j] >= disp[j]]_vars

(* LIVENESS: once failures stop, the UI equals the server and stays so. *)
Converge == <>[]Converged

(* Reachability witnesses (MC_witness_*.cfg: TLC must VIOLATE these) *)
NotDoneShown == ~(Converged /\ \A j \in Jobs : ver[j] = Terminal)
NotReplayConverged == ~(seen.replay /\ Converged /\ \E j \in Jobs : ver[j] = Terminal)
NotGapConverged == ~(seen.gap /\ Converged /\ fetch.st = "idle" /\ \A j \in Jobs : ver[j] = Terminal)
NotResyncConverged == ~(seen.resync /\ Converged /\ fetch.st = "idle" /\ \A j \in Jobs : ver[j] = Terminal)
NotRestartConverged == ~(budget.restart > 0 /\ cst = "open" /\ sub = "live" /\ Converged /\ \A j \in Jobs : ver[j] = Terminal)
=============================================================================
