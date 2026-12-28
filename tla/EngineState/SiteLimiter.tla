---------------------------- MODULE SiteLimiter ----------------------------
(***************************************************************************)
(* Image phase of one chapter job: ConcurrentImageWorkerPool               *)
(* (jobs/download/image-worker-pool.ts:13-47) x PerHostSiteLimiter          *)
(* (jobs/download/site-limiter.ts:30-104) x ModuleImageDownloader retry     *)
(* loop (engine/services/image-fetch.ts:48-83), one host.                   *)
(*                                                                         *)
(* Abstractions: one host (limiter state is per host, hosts independent);  *)
(* a hop outcome is ok | transient fail (status 0 / >500 -> retried) — the  *)
(* 4xx "no retry" branch is the same release path as ok; bytes/save are    *)
(* out of scope (the download model). Production wiring: download-lane.ts  *)
(* :765 `new PerHostSiteLimiter()` (default limit 0 = unlimited, never     *)
(* setHostLimit) and ONE limiter PER JOB — so L = 0 is the code; L > 0      *)
(* checks the limiter mechanism itself (what FMD2 MaxConnectionLimit > 0   *)
(* would exercise).                                                        *)
(***************************************************************************)
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS T, Imgs, L, RetryCount, FailBudget, CancelBudget,
          HostCap,          \* the cap the operator might EXPECT (finding check)
          MutantDoubleRelease, MutantNoCancelAll

Threads == 1..T
VARIABLES th, q, waitQ, active, cancelled, tries, nFail, nCancel, saved, gaveUp, lateGrant
vars == <<th, q, waitQ, active, cancelled, tries, nFail, nCancel, saved, gaveUp, lateGrant>>

Holding == {t \in Threads : th[t] = "hold"}

Init == /\ th = [t \in Threads |-> "idle"] /\ q = Imgs /\ waitQ = <<>>
        /\ active = 0 /\ cancelled = FALSE /\ tries = [t \in Threads |-> 0]
        /\ nFail = 0 /\ nCancel = 0 /\ saved = 0 /\ gaveUp = 0 /\ lateGrant = FALSE

\* runOne loop head (:25-32): shouldStop -> return; queue empty -> return
Take(t) == /\ th[t] = "idle"
           /\ th' = [th EXCEPT ![t] = IF cancelled THEN "stopped"
                                      ELSE IF q = 0 THEN "done" ELSE "acq"]
           /\ q' = IF ~cancelled /\ q > 0 THEN q - 1 ELSE q
           /\ tries' = [tries EXCEPT ![t] = 0]
           /\ UNCHANGED <<waitQ, active, cancelled, nFail, nCancel, saved, gaveUp, lateGrant>>

\* limiter.acquire (:48-67)
Acquire(t) ==
  /\ th[t] = "acq"
  /\ IF L = 0 THEN th' = [th EXCEPT ![t] = "hold"] /\ UNCHANGED <<active, waitQ>>
     ELSE IF cancelled THEN th' = [th EXCEPT ![t] = "idle"] /\ UNCHANGED <<active, waitQ>>
     ELSE IF active < L THEN th' = [th EXCEPT ![t] = "hold"] /\ active' = active + 1
                             /\ UNCHANGED waitQ
     ELSE th' = [th EXCEPT ![t] = "wait"] /\ waitQ' = Append(waitQ, t) /\ UNCHANGED active
  /\ UNCHANGED <<q, cancelled, tries, nFail, nCancel, saved, gaveUp, lateGrant>>

\* makeRelease (:79-93): hand-off keeps active; else decrement
ReleaseEff(t, thAfter) ==
  IF L = 0 THEN th' = thAfter /\ UNCHANGED <<active, waitQ, lateGrant>>
  ELSE IF waitQ /= <<>>
       THEN /\ th' = [thAfter EXCEPT ![Head(waitQ)] = "hold"]
            /\ waitQ' = Tail(waitQ)
            /\ active' = IF MutantDoubleRelease THEN active - 1 ELSE active
            /\ lateGrant' = (lateGrant \/ cancelled)
       ELSE th' = thAfter /\ active' = active - 1 /\ UNCHANGED <<waitQ, lateGrant>>

HopOk(t) == /\ th[t] = "hold"
            /\ ReleaseEff(t, [th EXCEPT ![t] = "idle"])
            /\ saved' = saved + 1
            /\ UNCHANGED <<q, cancelled, tries, nFail, nCancel, gaveUp>>
\* transport error / timeout / >500: retried up to RetryCount (:65-78); cancel stops retrying
HopFail(t) == /\ th[t] = "hold" /\ nFail < FailBudget
              /\ nFail' = nFail + 1
              /\ IF tries[t] < RetryCount /\ ~cancelled
                   THEN tries' = [tries EXCEPT ![t] = tries[t] + 1]
                        /\ UNCHANGED <<th, active, waitQ, gaveUp, lateGrant>>
                   ELSE ReleaseEff(t, [th EXCEPT ![t] = "idle"]) /\ gaveUp' = gaveUp + 1
                        /\ UNCHANGED tries
              /\ UNCHANGED <<q, cancelled, nCancel, saved>>

\* runner.cancel (download-runner.ts:154-157): token + limiter.cancelAll
Cancel == /\ nCancel < CancelBudget /\ ~cancelled
          /\ cancelled' = TRUE /\ nCancel' = nCancel + 1
          /\ IF MutantNoCancelAll THEN UNCHANGED <<th, waitQ>>
             ELSE /\ th' = [t \in Threads |-> IF th[t] = "wait" THEN "idle" ELSE th[t]]
                  /\ waitQ' = <<>>
          /\ UNCHANGED <<q, active, tries, nFail, saved, gaveUp, lateGrant>>

Next == \/ \E t \in Threads : Take(t) \/ Acquire(t) \/ HopOk(t) \/ HopFail(t)
        \/ Cancel
Spec == Init /\ [][Next]_vars /\ \A t \in Threads : WF_vars(Take(t)) /\ WF_vars(Acquire(t)) /\ WF_vars(HopOk(t))

TypeOK == th \in [Threads -> {"idle", "acq", "wait", "hold", "done", "stopped"}]
Bound == L > 0 => Cardinality(Holding) <= L
ActiveExact == L > 0 => active = Cardinality(Holding)
\* queued-but-unstarted fail fast: no slot is handed to a waiter after cancel (§4)
FailFast == ~lateGrant
ExpectedHostCap == Cardinality(Holding) <= HostCap
WaiterGranted == \A t \in Threads : th[t] = "wait" ~> th[t] \in {"hold", "idle"}
PoolTerminates == <>(\A t \in Threads : th[t] \in {"done", "stopped"})
W_AllSaved == ~(saved = Imgs /\ \A t \in Threads : th[t] = "done")
W_CancelledStop == ~(cancelled /\ \A t \in Threads : th[t] = "stopped")
=============================================================================
