---------------------------- MODULE EngineState ----------------------------
(***************************************************************************)
(* fmd-web ENGINE OFFLOAD + SHARED MODULE STATE protocol.                  *)
(*                                                                         *)
(* WHAT IS MODELLED (one module M, one cookie name, e.g. `sid` or          *)
(* `cf_clearance`; the code is per-name so one name is enough to show      *)
(* every per-name anomaly):                                                *)
(*  - main-side callers of the offloaded seams                             *)
(*      engine-thread.ts:309 OffloadedInfoService.getInfo     (InfoIds)    *)
(*      engine-thread.ts:387 OffloadedDownloadHooks.create    (CreateId)   *)
(*      engine-thread.ts:466 OffloadedDownloadHooks.call      (CallIds,    *)
(*        concurrent: ConcurrentImageWorkerPool runs maxThreads callers)   *)
(*      engine-thread.ts:450 OffloadedDownloadHooks.dispose   (DisposeId)  *)
(*    snapshot of the shared jar taken at dispatch (jarPairsOf, :241-247), *)
(*    merge-back of the worker jar after the reply (mergeJarBack :261-272) *)
(*  - the ONE engine worker: strict FIFO serialisation (worker.ts:457-461),*)
(*    per-op replica jar (jarFrom :192), per-chapter-session jar that      *)
(*    lives for the chapter (sessions map :236, :299), crash -> failAll    *)
(*    (engine-thread.ts:213-231), exit code 0 -> NO failAll (:228)         *)
(*  - the site: valid-cookie check, session rotation (Set-Cookie new),     *)
(*    module cookie deletion (RemoveCookies/ClearCookies), anti-bot        *)
(*    challenge -> FlareSolverr solve (subprocess-stub.ts:106 solveSync),  *)
(*    clearance expiry, net failures (timeout/reset/DNS/4xx/5xx/429/       *)
(*    truncated body all collapse to "hop failed, cookies unchanged"),     *)
(*    hung origin bounded by the per-event deadline / transport maxWait.   *)
(*  - MAIN-thread Lua: live-scrape walker (directory-walk.ts:124-214, runs *)
(*    over the LIVE SharedCookieJar, synchronous dispatch -> blocking      *)
(*    LoopbackHttpTransport.send Atomics.wait http-transport.ts:756-774;  *)
(*    its bypass = the MAIN-side FlareSolverrBypassExecutor assembly:572) *)
(*    and OnLogin (account-session.ts:119-220, assembly.ts:1220-1237      *)
(*    passes NO moduleState -> login cookies land in request-local jars). *)
(*  - process restart: ModuleStateService has NO persistence adapter      *)
(*    (assembly.ts:489) -> the jar is lost.                                *)
(*                                                                         *)
(* COOKIE ABSTRACTION. A cookie value is a record [p, s]: p = present,     *)
(* s = a globally fresh stamp of the write that produced it (a rotation,   *)
(* a solve, a login, or a deletion = tombstone [p |-> FALSE]). Stamps are  *)
(* only bookkeeping for the properties; the CODE stores no stamp, which is *)
(* exactly why MergeMode = "upsert" models module-state.ts:115-119         *)
(* (mergeEntries = set every pair, never delete) + the empty-list early    *)
(* return engine-thread.ts:266. MergeMode = "stamped" is the PROPOSED FIX  *)
(* (per-name version + tombstones; apply only newer). Sound for the        *)
(* properties because every anomaly is per-name and value-independent.     *)
(*                                                                         *)
(* NOT MODELLED (and why it is sound): log/availability forwarding (no     *)
(* jar effect); TaskWriter marshaling (separate state, no sharing);        *)
(* multiple cookie names (per-name independent in mergeEntries); multiple  *)
(* modules (states are per module, worker serialisation only couples them  *)
(* in time = more interleavings of the same shape); FlareSolverr pump      *)
(* internals (concurrency 2 / 60 s budget -> SolveFail always possible);   *)
(* the image byte fetch (plain fetch, NO cookies: image-fetch.ts:111 ->    *)
(* cannot touch the jar; its limiter is SiteLimiter.tla).                 *)
(* Main-side merge order: replies are merged in any order (over-approx);   *)
(* every reported trace also exists with FIFO merge order.                 *)
(***************************************************************************)
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS
  NI, NC,            \* # concurrent info ops, # chapter calls (one chapter session)
  MaxStamp,          \* bound on fresh cookie writes
  CrashBudget,       \* engine worker crashes (error / exit code != 0)
  Exit0Budget,       \* engine worker exit with code 0 (no failAll, :228)
  HangBudget,        \* hops that hang until the deadline
  FailBudget,        \* net failures (timeout/reset/DNS/4xx/5xx/429/truncated)
  ExpireBudget,      \* server-side session/clearance expiries
  CancelBudget,      \* user cancels the chapter job
  RestartBudget,     \* whole-process restart (SIGTERM/crash)
  TotalFaults,       \* cap on the SUM of all injected faults (keeps TLC bounded)
  WalkerOn, LoginOn, \* main-thread Lua paths present
  LoginWired,        \* FALSE = code (no moduleState at assembly.ts:1220)
  BypassOn,          \* browser sidecar profile enabled
  SiteChurn,         \* site may rotate / module may delete cookies
  Offload,           \* TRUE = engine-thread substrate (assembly.ts:443-452)
  Serial,            \* TRUE = worker promise chain (worker.ts:460); FALSE = mutant
  Deadline,          \* TRUE = per-event deadline / transport maxWait bounds a hang
  MergeMode,         \* "upsert" (code) | "stamped" (fix)
  FixSolveLease      \* FIX (story 48, F6): one anti-bot solve per module across threads

InfoIds  == 1..NI
CallIds  == (NI+1)..(NI+NC)
CreateId == NI+NC+1
DisposeId == NI+NC+2
Ops == 1..(NI+NC+2)
SnapOps == InfoIds \cup {CreateId}

NoCk == [p |-> FALSE, s |-> 99]         \* "reply carries no cookies"
Cookies == [p : BOOLEAN, s : 0..MaxStamp]
Pending == {"queued", "exec", "solving", "hung", "waitsolve"}
Terminal == {"done", "failed", "skipped"}

VARIABLES
  st, loc, rc, rok, opw, opdel, solved, ep,   \* per main-side op
  queue, wUp, sessAlive, sj,                  \* engine worker
  rq,                                         \* replies posted, not yet merged (FIFO)
  revBy,                                      \* ghost: ops whose merge rolled the jar back
  jar, hw, committed, delC, durC,             \* the module SharedCookieJar + ghosts
  srv, next,                                  \* site
  solW, solM, redundant,                      \* anti-bot
  walk, login, loginStamp, acct, cancelled,   \* main-thread Lua / user
  nCrash, nExit0, nHang, nFail, nExp, nCancel, nRestart

vars == <<st, loc, rc, rok, opw, opdel, solved, ep, queue, wUp, sessAlive, sj, rq, revBy,
          jar, hw, committed, delC, durC, srv, next, solW, solM, redundant,
          walk, login, loginStamp, acct, cancelled,
          nCrash, nExit0, nHang, nFail, nExp, nCancel, nRestart>>

opVars   == <<st, loc, rc, rok, opw, opdel, solved, ep, rq, revBy>>
wVars    == <<queue, wUp, sessAlive, sj>>
jarVars  == <<jar, hw, committed, delC, durC>>
envVars  == <<nCrash, nExit0, nHang, nFail, nExp, nCancel, nRestart>>

FaultOK == nCrash + nExit0 + nHang + nFail + nExp + nCancel + nRestart < TotalFaults

Max(a, b) == IF a > b THEN a ELSE b
Valid(c) == c.p /\ c.s = srv
Fresh == next <= MaxStamp
\* story 48 (FixSolveLease): the per-module solve lease is free iff no solver runs
SolveLeaseFree == solW + solM = 0
Busy == \E o \in Ops : st[o] \in {"exec", "solving", "hung", "waitsolve"}

\* "the main thread blocks on module I/O" (DESIGN-NORTHSTAR §3)
MainBlocked == \/ walk \in {"hop", "solving", "waitsolve"}
               \/ login = "hop"
               \/ (~Offload /\ Busy)

Cur(o) == IF o \in CallIds THEN sj ELSE loc[o]
SetCur(o, c) == IF o \in CallIds
                  THEN sj' = c /\ UNCHANGED loc
                  ELSE loc' = [loc EXCEPT ![o] = c] /\ UNCHANGED sj

Reply(o, ok, c) == /\ st'  = [st  EXCEPT ![o] = "replied"]
                   /\ rq'  = Append(rq, o)
                   /\ rok' = [rok EXCEPT ![o] = ok]
                   /\ rc'  = [rc  EXCEPT ![o] = c]

\* main-thread direct write to the LIVE jar (walker / wired login)
DirectWrite(c) == /\ jar' = c
                  /\ hw' = Max(hw, c.s)
                  /\ committed' = Max(committed, c.s)
                  /\ durC' = Max(durC, c.s)
                  /\ delC' = IF c.p THEN delC ELSE Max(delC, c.s)

\* module-state.ts:115-119 mergeEntries (+ engine-thread.ts:266 empty early-return)
MergeInto(c) ==
  IF MergeMode = "upsert"
    THEN IF c.p THEN jar' = c /\ hw' = Max(hw, c.s) ELSE UNCHANGED <<jar, hw>>
    ELSE IF c.s > jar.s THEN jar' = c /\ hw' = Max(hw, c.s) ELSE UNCHANGED <<jar, hw>>

Init ==
  /\ st = [o \in Ops |-> "idle"]
  /\ loc = [o \in Ops |-> NoCk]
  /\ rc = [o \in Ops |-> NoCk]
  /\ rok = [o \in Ops |-> FALSE]
  /\ opw = [o \in Ops |-> 0]
  /\ opdel = [o \in Ops |-> FALSE]
  /\ solved = {}
  /\ ep = [o \in Ops |-> 0]
  /\ queue = <<>>
  /\ rq = <<>>
  /\ revBy = {}
  /\ wUp = FALSE
  /\ sessAlive = FALSE
  /\ sj = NoCk
  /\ jar = [p |-> TRUE, s |-> 1]      \* a valid session already in the jar
  /\ hw = 1 /\ committed = 1 /\ delC = 0 /\ durC = 1
  /\ srv = 1 /\ next = 2
  /\ solW = 0 /\ solM = 0 /\ redundant = FALSE
  /\ walk = "idle" /\ login = "idle" /\ loginStamp = 0 /\ acct = 0
  /\ cancelled = FALSE
  /\ nCrash = 0 /\ nExit0 = 0 /\ nHang = 0 /\ nFail = 0
  /\ nExp = 0 /\ nCancel = 0 /\ nRestart = 0

-----------------------------------------------------------------------------
(* MAIN side: dispatch = thread.call (engine-thread.ts:168-179). Snapshot   *)
(* ops read the live jar synchronously right before postMessage            *)
(* (:310-333 info, :399-415 create). ensureWorker respawns (:193-234).     *)
Dispatch(o) ==
  /\ st[o] = "idle"
  /\ CASE o \in InfoIds  -> TRUE
       [] o = CreateId   -> TRUE
       [] o \in CallIds  -> st[CreateId] = "done" /\ ~cancelled
       [] o = DisposeId  -> st[CreateId] = "done" /\ \A c \in CallIds : st[c] \in Terminal
  /\ st' = [st EXCEPT ![o] = "queued"]
  /\ queue' = Append(queue, o)
  /\ wUp' = TRUE
  /\ loc' = IF o \in SnapOps THEN [loc EXCEPT ![o] = jar] ELSE loc
  /\ ep' = [ep EXCEPT ![o] = nCrash + nExit0]
  /\ UNCHANGED <<rq, revBy, rc, rok, opw, opdel, solved, sessAlive, sj>>
  /\ UNCHANGED <<jarVars, srv, next, solW, solM, redundant, walk, login,
                 loginStamp, acct, cancelled, envVars>>

\* runner stops issuing calls after cancel / failed create (download-runner.ts:184-264,
\* download-lane: create threw -> hooks undefined -> no dispose)
Skip(o) ==
  /\ st[o] = "idle"
  /\ \/ o \in CallIds /\ (cancelled \/ st[CreateId] = "failed")
     \/ o = DisposeId /\ st[CreateId] = "failed"
  /\ st' = [st EXCEPT ![o] = "skipped"]
  /\ UNCHANGED <<rq, revBy, loc, rc, rok, opw, opdel, solved, ep, wVars, jarVars, srv, next,
                 solW, solM, redundant, walk, login, loginStamp, acct, cancelled, envVars>>

\* main-side mergeJarBack: :336 info, :418 create, :458 dispose, :485 call.
\* Merges ALSO on ok=false (merge precedes the ok check). NoCk = the worker's
\* outer catch reply (worker.ts:452-454: unknown session / malformed).
Merge(o) ==
  /\ st[o] = "replied"
  /\ rq /= <<>> /\ Head(rq) = o            \* message events are FIFO; the merge
  /\ rq' = Tail(rq)                          \* completes in microtasks (no macrotask gap)
  /\ IF rc[o] = NoCk
       THEN UNCHANGED <<jar, hw, committed, delC, durC>>
       ELSE /\ MergeInto(rc[o])
            /\ committed' = Max(committed, opw[o])
            /\ durC' = Max(durC, opw[o])
            /\ delC' = IF opdel[o] THEN Max(delC, opw[o]) ELSE delC
  /\ st' = [st EXCEPT ![o] = IF rok[o] /\ rc[o] /= NoCk THEN "done" ELSE "failed"]
  /\ revBy' = IF jar'.s < jar.s THEN revBy \cup {o} ELSE revBy
  /\ UNCHANGED <<loc, rc, rok, opw, opdel, solved, ep, wVars, srv, next, solW, solM,
                 redundant, walk, login, loginStamp, acct, cancelled, envVars>>

-----------------------------------------------------------------------------
(* ENGINE WORKER (engine-thread-worker.ts).                                *)
Start ==
  /\ wUp /\ queue /= <<>>
  /\ Serial => ~Busy                   \* chain = chain.then(handle) :460
  /\ st' = [st EXCEPT ![Head(queue)] = "exec"]
  /\ queue' = Tail(queue)
  /\ UNCHANGED <<rq, revBy, loc, rc, rok, opw, opdel, solved, ep, wUp, sessAlive, sj, jarVars,
                 srv, next, solW, solM, redundant, walk, login, loginStamp, acct,
                 cancelled, envVars>>

UnchangedExec == UNCHANGED <<revBy, ep, queue, wUp, jarVars, walk, login, loginStamp, acct,
                             cancelled, envVars>>

\* createChapterSession :276-301 — session jar seeded from the CREATE snapshot
ExecCreate ==
  /\ st[CreateId] = "exec"
  /\ sj' = loc[CreateId] /\ sessAlive' = TRUE
  /\ Reply(CreateId, TRUE, loc[CreateId])
  /\ UNCHANGED <<loc, opw, opdel, solved, srv, next, solW, solM, redundant>>
  /\ UnchangedExec

\* disposeChapterSession :345-356 (unknown session -> outer catch, no cookies)
ExecDispose ==
  /\ st[DisposeId] = "exec"
  /\ IF sessAlive
       THEN Reply(DisposeId, TRUE, sj) /\ sessAlive' = FALSE
       ELSE Reply(DisposeId, FALSE, NoCk) /\ UNCHANGED sessAlive
  /\ UNCHANGED <<loc, sj, opw, opdel, solved, srv, next, solW, solM, redundant>>
  /\ UnchangedExec

\* callChapterSession :309-312 after a worker restart: unknown session
ExecDeadSession(o) ==
  /\ o \in CallIds /\ st[o] = "exec" /\ ~sessAlive
  /\ Reply(o, FALSE, NoCk)
  /\ UNCHANGED <<loc, sj, sessAlive, opw, opdel, solved, srv, next, solW, solM, redundant>>
  /\ UnchangedExec

HopOp(o) == st[o] = "exec" /\ (o \in InfoIds \/ (o \in CallIds /\ sessAlive))

\* runInfo :243-274 / callChapterSession :303-343 — one module HTTP hop
HopOk(o) ==
  /\ HopOp(o) /\ Valid(Cur(o))
  /\ Reply(o, TRUE, Cur(o))
  /\ UNCHANGED <<loc, sj, sessAlive, opw, opdel, solved, srv, next, solW, solM, redundant>>
  /\ UnchangedExec

\* Set-Cookie rotation (http-pipeline.ts:440-443 addServerCookie into the replica)
HopRotate(o) ==
  /\ HopOp(o) /\ SiteChurn /\ Valid(Cur(o)) /\ Fresh
  /\ LET c == [p |-> TRUE, s |-> next] IN
       /\ SetCur(o, c) /\ Reply(o, TRUE, c)
  /\ srv' = next /\ next' = next + 1
  /\ opw' = [opw EXCEPT ![o] = next]
  /\ UNCHANGED <<sessAlive, opdel, solved, solW, solM, redundant>>
  /\ UnchangedExec

\* module RemoveCookies / ClearCookies (http-cookies.ts:139-141,176-185) on the replica
HopDelete(o) ==
  /\ HopOp(o) /\ SiteChurn /\ Cur(o).p /\ Fresh
  /\ LET c == [p |-> FALSE, s |-> next] IN
       /\ SetCur(o, c) /\ Reply(o, TRUE, c)
  /\ next' = next + 1
  /\ opw' = [opw EXCEPT ![o] = next]
  /\ opdel' = [opdel EXCEPT ![o] = TRUE]
  /\ UNCHANGED <<sessAlive, solved, srv, solW, solM, redundant>>
  /\ UnchangedExec

\* anti-bot challenge -> websitebypass Lua -> RunCommandHide -> solveSync (worker executor)
HopChallenge(o) ==
  /\ HopOp(o) /\ BypassOn /\ ~Valid(Cur(o))
  /\ FixSolveLease => SolveLeaseFree
  /\ st' = [st EXCEPT ![o] = "solving"]
  /\ solW' = solW + 1
  /\ redundant' = (redundant \/ Valid(jar))  \* main jar already held a valid cookie
  /\ UNCHANGED <<rq, revBy, loc, sj, sessAlive, rc, rok, opw, opdel, solved, srv, next, solM>>
  /\ UnchangedExec

\* no sidecar: 403/503 challenge page -> module returns net_problem
Hop403(o) ==
  /\ HopOp(o) /\ ~BypassOn /\ ~Valid(Cur(o))
  /\ Reply(o, FALSE, Cur(o))
  /\ UNCHANGED <<loc, sj, sessAlive, opw, opdel, solved, srv, next, solW, solM, redundant>>
  /\ UnchangedExec

\* timeout / reset / DNS / 4xx / 429 / 5xx / truncated body: error reply WITH cookies (:270, :328)
HopNetFail(o) ==
  /\ HopOp(o) /\ nFail < FailBudget /\ FaultOK
  /\ Reply(o, FALSE, Cur(o))
  /\ nFail' = nFail + 1
  /\ UNCHANGED <<loc, sj, sessAlive, opw, opdel, solved, srv, next, solW, solM, redundant>>
  /\ UNCHANGED <<revBy, ep, queue, wUp, jarVars, walk, login, loginStamp, acct, cancelled,
                 nCrash, nExit0, nHang, nExp, nCancel, nRestart>>

HopHang(o) ==
  /\ HopOp(o) /\ nHang < HangBudget /\ FaultOK
  /\ st' = [st EXCEPT ![o] = "hung"]
  /\ nHang' = nHang + 1
  /\ UNCHANGED <<rq, revBy, loc, rc, rok, sj, sessAlive, opw, opdel, solved, srv, next, solW, solM, redundant>>
  /\ UNCHANGED <<ep, queue, wUp, jarVars, walk, login, loginStamp, acct, cancelled,
                 nCrash, nExit0, nFail, nExp, nCancel, nRestart>>

\* DeadlineAbortHandle / transport maxWait (http-transport.ts:753-771)
DeadlineFire(o) ==
  /\ Deadline /\ st[o] = "hung"
  /\ Reply(o, FALSE, Cur(o))
  /\ UNCHANGED <<loc, sj, sessAlive, opw, opdel, solved, srv, next, solW, solM, redundant>>
  /\ UnchangedExec

\* FIX (story 48, EngineState F6): the per-module solve lease
\* (engine/state/bypass-lease.ts, shared memory every engine thread sees).
\* The lease is held exactly while a solve is in flight, so it is free iff
\* no solver runs. A challenged hop that finds it held WAITS (its thread
\* blocks, bounded by the solve budget + margin) and, once the solve ends,
\* REUSES its published result: a solved clearance is adopted as its own
\* (over-approximated: any valid current session), a failed solve fails
\* the hop, a lease freed with no result (the solver's thread died)
\* retries the challenge. The wait can always time out (WaitFail).

HopWaitSolve(o) ==
  /\ FixSolveLease /\ HopOp(o) /\ BypassOn /\ ~Valid(Cur(o)) /\ ~SolveLeaseFree
  /\ st' = [st EXCEPT ![o] = "waitsolve"]
  /\ UNCHANGED <<rq, revBy, loc, sj, sessAlive, rc, rok, opw, opdel, solved, srv, next, solW, solM,
                 redundant>>
  /\ UnchangedExec

WaitDone(o) ==
  /\ st[o] = "waitsolve" /\ SolveLeaseFree
  /\ \/ /\ srv # 0                                   \* reuse the solved clearance
        /\ LET c == [p |-> TRUE, s |-> srv] IN SetCur(o, c) /\ Reply(o, TRUE, c)
     \/ /\ Reply(o, FALSE, Cur(o)) /\ UNCHANGED <<loc, sj>>   \* the solve failed
     \/ /\ st' = [st EXCEPT ![o] = "exec"]                \* no result: challenge again
        /\ UNCHANGED <<loc, sj, rq, rok, rc>>
  /\ UNCHANGED <<sessAlive, opw, opdel, solved, srv, next, solW, solM, redundant>>
  /\ UnchangedExec

WaitFail(o) ==       \* the waiter's own budget (solve budget + margin) expired
  /\ st[o] = "waitsolve"
  /\ Reply(o, FALSE, Cur(o))
  /\ UNCHANGED <<loc, sj, sessAlive, opw, opdel, solved, srv, next, solW, solM, redundant>>
  /\ UnchangedExec

SolveOk(o) ==
  /\ st[o] = "solving" /\ Fresh
  /\ LET c == [p |-> TRUE, s |-> next] IN
       /\ SetCur(o, c) /\ Reply(o, TRUE, c)
  /\ srv' = next /\ next' = next + 1
  /\ opw' = [opw EXCEPT ![o] = next]
  /\ solved' = solved \cup {o}
  /\ solW' = solW - 1
  /\ UNCHANGED <<sessAlive, opdel, solM, redundant>>
  /\ UnchangedExec

\* sidecar unhealthy / unsolved / 60 s budget (bypass-adapter.ts:335-379): always possible
SolveFail(o) ==
  /\ st[o] = "solving"
  /\ Reply(o, FALSE, Cur(o))
  /\ solW' = solW - 1
  /\ UNCHANGED <<loc, sj, sessAlive, opw, opdel, solved, srv, next, solM, redundant>>
  /\ UnchangedExec

ExecStep(o) == \/ (o = CreateId /\ ExecCreate)
               \/ (o = DisposeId /\ ExecDispose)
               \/ ExecDeadSession(o)
               \/ HopOk(o) \/ HopRotate(o) \/ HopDelete(o) \/ HopChallenge(o) \/ Hop403(o)

\* worker 'error' / exit(code != 0): failAll + forget (engine-thread.ts:213-227)
Crash ==
  /\ wUp /\ nCrash < CrashBudget /\ FaultOK
  /\ nCrash' = nCrash + 1
  /\ wUp' = FALSE /\ queue' = <<>> /\ sessAlive' = FALSE /\ sj' = NoCk
  /\ st' = [o \in Ops |-> IF st[o] \in Pending THEN "failed" ELSE st[o]]
  /\ solW' = 0
  /\ UNCHANGED <<rq, revBy, loc, rc, rok, opw, opdel, solved, ep, jarVars, srv, next, solM, redundant,
                 walk, login, loginStamp, acct, cancelled,
                 nExit0, nHang, nFail, nExp, nCancel, nRestart>>

\* worker exit(code 0): pending NOT rejected (engine-thread.ts:225-230)
Exit0 ==
  /\ wUp /\ nExit0 < Exit0Budget /\ FaultOK
  /\ nExit0' = nExit0 + 1
  /\ wUp' = FALSE /\ queue' = <<>> /\ sessAlive' = FALSE /\ sj' = NoCk
  /\ st' = [o \in Ops |-> IF st[o] \in Pending THEN "orphan" ELSE st[o]]
  /\ solW' = 0
  /\ UNCHANGED <<rq, revBy, loc, rc, rok, opw, opdel, solved, ep, jarVars, srv, next, solM, redundant,
                 walk, login, loginStamp, acct, cancelled,
                 nCrash, nHang, nFail, nExp, nCancel, nRestart>>

-----------------------------------------------------------------------------
(* ENVIRONMENT / USER                                                       *)
Expire ==
  /\ nExp < ExpireBudget /\ FaultOK /\ srv /= 0
  /\ srv' = 0 /\ nExp' = nExp + 1
  /\ UNCHANGED <<opVars, wVars, jarVars, next, solW, solM, redundant, walk, login,
                 loginStamp, acct, cancelled, nCrash, nExit0, nHang, nFail, nCancel, nRestart>>

\* DownloadChapterRunner.cancel (download-runner.ts:154-157): no abort message
\* reaches the worker; in-flight calls run to completion and still merge.
Cancel ==
  /\ nCancel < CancelBudget /\ FaultOK /\ ~cancelled
  /\ cancelled' = TRUE /\ nCancel' = nCancel + 1
  /\ UNCHANGED <<opVars, wVars, jarVars, srv, next, solW, solM, redundant, walk, login,
                 loginStamp, acct, nCrash, nExit0, nHang, nFail, nExp, nRestart>>

\* whole-process restart: in-memory ModuleStateService (assembly.ts:489, no persistence)
Restart ==
  /\ nRestart < RestartBudget /\ FaultOK
  /\ nRestart' = nRestart + 1
  /\ st' = [o \in Ops |-> IF st[o] \in Pending \cup {"replied"} THEN "failed" ELSE st[o]]
  /\ wUp' = FALSE /\ queue' = <<>> /\ sessAlive' = FALSE /\ sj' = NoCk /\ rq' = <<>>
  /\ jar' = [p |-> FALSE, s |-> 0] /\ hw' = 0 /\ committed' = 0 /\ delC' = 0
  /\ UNCHANGED durC
  /\ solW' = 0 /\ solM' = 0
  /\ walk' = IF walk \in {"hop", "solving", "waitsolve"} THEN "fail" ELSE walk
  /\ login' = IF login = "hop" THEN "fail" ELSE login
  /\ UNCHANGED <<revBy, loc, rc, rok, opw, opdel, solved, ep, srv, next, redundant, loginStamp,
                 acct, cancelled, nCrash, nExit0, nHang, nFail, nExp, nCancel>>

-----------------------------------------------------------------------------
(* MAIN-THREAD walker (directory-walk.ts:124-214) over the LIVE jar.        *)
WalkU == UNCHANGED <<opVars, wVars, solW, redundant, login, loginStamp, acct, cancelled>>

WalkStart ==
  /\ WalkerOn /\ walk = "idle" /\ walk' = "hop"
  /\ UNCHANGED <<jarVars, srv, next, solM>> /\ WalkU /\ UNCHANGED envVars
WalkOk ==
  /\ walk = "hop" /\ Valid(jar) /\ walk' = "ok"
  /\ UNCHANGED <<jarVars, srv, next, solM>> /\ WalkU /\ UNCHANGED envVars
WalkRotate ==
  /\ walk = "hop" /\ SiteChurn /\ Valid(jar) /\ Fresh
  /\ DirectWrite([p |-> TRUE, s |-> next]) /\ srv' = next /\ next' = next + 1
  /\ walk' = "ok"
  /\ UNCHANGED solM /\ WalkU /\ UNCHANGED envVars
WalkDelete ==
  /\ walk = "hop" /\ SiteChurn /\ jar.p /\ Fresh
  /\ DirectWrite([p |-> FALSE, s |-> next]) /\ next' = next + 1
  /\ walk' = "ok"
  /\ UNCHANGED <<srv, solM>> /\ WalkU /\ UNCHANGED envVars
WalkChallenge ==   \* main-side executor (assembly.ts:572-574 -> directory-walk.ts:179)
  /\ walk = "hop" /\ BypassOn /\ ~Valid(jar)
  /\ FixSolveLease => SolveLeaseFree
  /\ walk' = "solving" /\ solM' = solM + 1
  /\ UNCHANGED <<jarVars, srv, next>> /\ WalkU /\ UNCHANGED envVars
Walk403 ==
  /\ walk = "hop" /\ ~BypassOn /\ ~Valid(jar) /\ walk' = "fail"
  /\ UNCHANGED <<jarVars, srv, next, solM>> /\ WalkU /\ UNCHANGED envVars
WalkNetFail ==
  /\ walk = "hop" /\ nFail < FailBudget /\ FaultOK /\ nFail' = nFail + 1 /\ walk' = "fail"
  /\ UNCHANGED <<jarVars, srv, next, solM>> /\ WalkU
  /\ UNCHANGED <<nCrash, nExit0, nHang, nExp, nCancel, nRestart>>
WalkSolveOk ==
  /\ walk = "solving" /\ Fresh
  /\ DirectWrite([p |-> TRUE, s |-> next]) /\ srv' = next /\ next' = next + 1
  /\ solM' = solM - 1 /\ walk' = "ok"
  /\ WalkU /\ UNCHANGED envVars
WalkSolveFail ==
  /\ walk = "solving" /\ solM' = solM - 1 /\ walk' = "fail"
  /\ UNCHANGED <<jarVars, srv, next>> /\ WalkU /\ UNCHANGED envVars

\* FIX (story 48): the walker side of the lease. Its reuse of a solved
\* clearance is modelled as the hop succeeding (its jar write is not
\* modelled; configs with FixSolveLease check P5 and liveness only).
WalkWaitSolve ==
  /\ FixSolveLease /\ walk = "hop" /\ BypassOn /\ ~Valid(jar) /\ ~SolveLeaseFree
  /\ walk' = "waitsolve"
  /\ UNCHANGED <<jarVars, srv, next, solM>> /\ WalkU /\ UNCHANGED envVars
WalkWaitDone ==
  /\ walk = "waitsolve"
  /\ \/ SolveLeaseFree /\ walk' \in {"ok", "hop"}       \* reused / no result: challenge again
     \/ walk' = "fail"                                   \* failed solve or its own budget
  /\ UNCHANGED <<jarVars, srv, next, solM>> /\ WalkU /\ UNCHANGED envVars

WalkStep == WalkOk \/ WalkRotate \/ WalkDelete \/ WalkChallenge \/ Walk403 \/ WalkWaitSolve
WalkSolve == WalkSolveOk \/ WalkSolveFail

(* MAIN-THREAD OnLogin (account-session.ts:119-220; account-service.ts:168-215) *)
LoginU == UNCHANGED <<opVars, wVars, solW, solM, redundant, walk, cancelled>>
LoginStart ==
  /\ LoginOn /\ login = "idle" /\ login' = "hop"
  /\ UNCHANGED <<jarVars, srv, next, loginStamp, acct>> /\ LoginU /\ UNCHANGED envVars
\* POST login -> Set-Cookie new session into the HTTP object's jar. With no
\* sharedCookies that jar is request-local (http-cookies.ts:41 CookieJar fallback);
\* only MODULE.Account.Cookies reaches the account row (acct).
LoginOk ==
  /\ login = "hop" /\ Fresh
  /\ srv' = next /\ next' = next + 1 /\ loginStamp' = next /\ acct' = next
  /\ IF LoginWired THEN DirectWrite([p |-> TRUE, s |-> next])
                   ELSE UNCHANGED jarVars
  /\ login' = "ok"
  /\ LoginU /\ UNCHANGED envVars
LoginInvalid ==    \* asInvalid credentials
  /\ login = "hop" /\ login' = "fail"
  /\ UNCHANGED <<jarVars, srv, next, loginStamp, acct>> /\ LoginU /\ UNCHANGED envVars
LoginNetFail ==
  /\ login = "hop" /\ nFail < FailBudget /\ FaultOK /\ nFail' = nFail + 1 /\ login' = "fail"
  /\ UNCHANGED <<jarVars, srv, next, loginStamp, acct>> /\ LoginU
  /\ UNCHANGED <<nCrash, nExit0, nHang, nExp, nCancel, nRestart>>

-----------------------------------------------------------------------------
Next ==
  \/ \E o \in Ops : Dispatch(o) \/ Skip(o) \/ Merge(o) \/ ExecStep(o)
                    \/ HopNetFail(o) \/ HopHang(o) \/ DeadlineFire(o)
                    \/ SolveOk(o) \/ SolveFail(o)
                    \/ HopWaitSolve(o) \/ WaitDone(o) \/ WaitFail(o)
  \/ WalkWaitDone
  \/ Start \/ Crash \/ Exit0 \/ Expire \/ Cancel \/ Restart
  \/ WalkStart \/ WalkStep \/ WalkNetFail \/ WalkSolve
  \/ LoginStart \/ LoginOk \/ LoginInvalid \/ LoginNetFail

\* Fairness: every protocol step is weakly fair; failure actions (Crash, Exit0,
\* NetFail, Hang, Expire, Cancel, Restart) carry NO fairness and are budgeted.
Fairness ==
  /\ \A o \in Ops : WF_vars(Dispatch(o)) /\ WF_vars(Skip(o)) /\ WF_vars(Merge(o))
                    /\ WF_vars(ExecStep(o)) /\ WF_vars(DeadlineFire(o))
                    /\ WF_vars(SolveOk(o) \/ SolveFail(o))
                    /\ WF_vars(HopWaitSolve(o)) /\ WF_vars(WaitDone(o) \/ WaitFail(o))
  /\ WF_vars(Start)
  /\ WF_vars(WalkStart) /\ WF_vars(WalkStep) /\ WF_vars(WalkSolve) /\ WF_vars(WalkWaitDone)
  /\ WF_vars(LoginStart) /\ WF_vars(LoginOk \/ LoginInvalid)

Spec == Init /\ [][Next]_vars /\ Fairness

-----------------------------------------------------------------------------
(* SAFETY                                                                  *)
TypeOK ==
  /\ st \in [Ops -> {"idle", "queued", "exec", "solving", "hung", "waitsolve", "replied",
                     "done", "failed", "skipped", "orphan"}]
  /\ jar \in Cookies /\ sj \in Cookies \cup {NoCk}
  /\ solW \in 0..Cardinality(Ops) /\ solM \in 0..1

\* P1 no rollback: the shared jar never goes back to an older write
NoRevert == jar.s = hw
\* P1' the long-lived chapter-session jar specifically (engine-thread-worker.ts:299,339)
NoCallRevert == revBy \cap CallIds = {}
\* P2 no lost update: every committed write (merged or direct) is reflected
NoLostWrite == jar.s >= committed
\* P3 a committed deletion is never undone by an older value
NoResurrection == ~(jar.p /\ jar.s < delC)
\* P4 login cookies are visible to later module requests
LoginVisible == (login = "ok" /\ loginStamp > 0) => jar.s >= loginStamp
\* P5 at most one anti-bot solver in flight per module
SingleSolver == solW + solM <= 1
\* P5b no solve while the shared jar already holds a valid clearance
NoRedundantSolve == ~redundant
\* P6 the main loop never blocks on module I/O
NoMainBlock == ~MainBlocked
\* P7 committed cookies survive a process restart
DurableCookies == jar.s >= durC

(* LIVENESS                                                                *)
OpSettles == \A o \in Ops : (st[o] \in Pending \cup {"replied"}) ~> (st[o] \in Terminal)
ChallengeResolves == \A o \in Ops : (st[o] = "solving") ~> (st[o] \in {"replied"} \cup Terminal)
\* story 48: a hop waiting on another thread's solve always goes ahead or fails
WaiterResolves == \A o \in Ops : (st[o] = "waitsolve") ~> (st[o] \in {"replied", "exec"} \cup Terminal)
WalkWaiterResolves == (walk = "waitsolve") ~> (walk # "waitsolve")
MainUnblocks == MainBlocked ~> ~MainBlocked
ChapterFinishes == <>(st[DisposeId] \in Terminal)
HappyAllDone == <>(\A o \in Ops : st[o] = "done")

(* REACHABILITY WITNESSES (TLC must report these as violated)              *)
W_InfoDone      == ~(\E o \in InfoIds : st[o] = "done")
W_ChapterDone   == ~(st[DisposeId] = "done" /\ \A c \in CallIds : st[c] = "done")
W_SolveThenOk   == ~(\E o \in solved : st[o] = "done" /\ jar.s = opw[o])
W_RotationMerged == ~(\E o \in Ops : opw[o] > 1 /\ ~opdel[o] /\ st[o] = "done" /\ jar.s = opw[o])
W_CrashRecover  == ~(nCrash > 0 /\ \E o \in Ops : ep[o] > 0 /\ st[o] = "done")
W_LoginOk       == ~(login = "ok" /\ loginStamp > 0)
W_WalkOk        == ~(walk = "ok")
\* story 48: a challenged hop reused another thread's solve (action witness)
W_SolveReused   == [][~(\E o \in Ops : st[o] = "waitsolve" /\ st'[o] = "replied" /\ rok'[o])]_vars
W_WalkSolved    == ~(walk = "ok" /\ jar.p /\ jar.s > 1 /\ solM = 0 /\ nExp > 0)
=============================================================================
