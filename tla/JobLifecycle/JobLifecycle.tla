---------------------------- MODULE JobLifecycle ----------------------------
(***************************************************************************)
(* fmd-web DOWNLOAD JOB LIFECYCLE — SQLite job queue + download lane.      *)
(*                                                                         *)
(* Code modelled (paths relative to server/src):                           *)
(*   jobs/lanes.ts:13-20              TRANSITIONS table                    *)
(*   jobs/queue/state-machine.ts:84   assertJobTransition                  *)
(*   jobs/queue/queue.ts              SqliteJobQueue (claim 330-346,       *)
(*        enqueue 408-431, resume 459, hold 486, remove 513, transition    *)
(*        529-567 (CAS "WHERE state=@from" 376), recoverOrphans 378/668,   *)
(*        staleRunningJobs 674) and LaneRunner (runSlot 828-869,           *)
(*        applyOutcome 871-917)                                            *)
(*   runtime/download-lane.ts         RuntimeJobService (createDownload    *)
(*        257, enqueueChained 295, cancel 384, action 459-502, remove 505, *)
(*        bulkAction 532), ActiveDownloadRegistry 579, downloadLane 718    *)
(*   jobs/download/download-runner.ts run() 159-291                       *)
(*   jobs/library/finalize.ts 158-193, store.ts recordLibraryFile 610,     *)
(*        completeChapter 464                                              *)
(*   runtime/assembly.ts:670-689, 789-793, 965 (wiring; recoverOnOpen)     *)
(*   jobs/favorites/engine.ts:183 + assembly.ts:1028 (KEYLESS enqueue)     *)
(*                                                                         *)
(* ABSTRACTIONS (and why they are sound for the properties checked):       *)
(*  A1 Node is single-threaded. Every synchronous code stretch is ONE      *)
(*     atomic step for API calls and other workers. The only interleaving  *)
(*     points of a handler are its awaits: pacer.acquire (754),            *)
(*     createHooks (764), runner.run (800), packer.pack (928),             *)
(*     hooks.dispose (1015). The stretch pack-resolved -> finalize ->      *)
(*     recordLibraryFile -> completeChapter -> setProgress -> return is    *)
(*     synchronous: it is split into steps ONLY so that a process crash    *)
(*     can land between them; the predicate Busy blocks every other actor  *)
(*     (API, other workers, claims) while a worker is inside it.           *)
(*     claim -> handler start -> the "cancelled before start" check (736)  *)
(*     is also one synchronous tick (runSlot 837-844), so it is folded     *)
(*     into Claim and that check can never fire.                           *)
(*  A2 Claim picks ANY claimable row (over-approximates ORDER BY priority  *)
(*     DESC, id ASC): sound for safety; for liveness all claimable rows    *)
(*     are finite so the ordering does not matter.                         *)
(*  A3 Time: next_attempt_at is a boolean `due`; Tick makes a backing-off  *)
(*     retry row due (time passes). Backoff length is irrelevant.          *)
(*  A4 Network/upstream failures (timeout, reset, DNS, 403/404/429, 5xx,   *)
(*     anti-bot page, truncated/zero-byte body, malformed page list) all   *)
(*     surface to the lane as one of three runner results: image failures  *)
(*     -> outcome 'retry' (818); no pages / TaskStart/GetPageNumber false  *)
(*     -> 'failed' (823); thrown error (hooks load, writeMarkers ENOSPC    *)
(*     at 281) -> 'failed' net (1007). They are modelled as those          *)
(*     outcomes under the NetFail budget. A never-responding peer is Hang. *)
(*  A5 Storage failures (ENOSPC/EACCES/rename/fsync throw) at pack,        *)
(*     finalize, recordLibraryFile, completeChapter throw out of the       *)
(*     handler -> 'failed' net (1006). Finalize is atomic (rename commit,  *)
(*     finalize.ts:189), so a failed/crashed finalize leaves the library   *)
(*     path unchanged; .tmp litter is not modelled (not observable).       *)
(*  A6 One library path per chapter (file[c], lib[c] = library_files row,  *)
(*     ledger[c] = downloaded_chapters entry). Settings changes that move  *)
(*     the path between attempts (output format/template) are NOT          *)
(*     modelled (noted in README).                                         *)
(*  A7 Idempotency keys are modelled structurally: BASE = <<>>, chained    *)
(*     `<key>#n` = Append(key, n), NOKEY = <<0>>. The chain is bounded by  *)
(*     NMax/MaxDepth (code: 64, unbounded depth); exceeding the bound is   *)
(*     treated as the code's 409 "chain exhausted" (a model artifact that  *)
(*     can only SUPPRESS inserts, so duplicate findings remain valid).     *)
(*  A8 Progress coalescing (coalesce.ts) is not modelled except the        *)
(*     libraryPath snapshot (`path`), which delete(+data) reads.           *)
(*  A9 attempts is exact (bounded by budgets); maxAttempts = MaxAttempts.  *)
(*  A10 One process; recoverOrphans runs at boot (queue.ts:433).           *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets, Sequences

CONSTANTS
  Chapters,        \* chapters (module, link) identities
  MaxJobs,         \* job-row id pool 1..MaxJobs
  Workers,         \* lane slots (parallelChapters)
  MaxAttempts,     \* LaneRunner maxAttempts (queue.ts:780, default 3)
  NMax, MaxDepth,  \* idempotency chain bound (A7)
  MaxCrash,        \* process crashes (kill -9 / OOM / power / drain timeout)
  MaxSigterm,      \* graceful SIGTERM drains
  MaxNetFail,      \* network/upstream failures (A4)
  MaxStoreFail,    \* storage failures (A5)
  MaxApi,          \* user API calls
  MaxOpFile,       \* operator deletes/moves the library file by hand
  MaxHang,         \* handler awaits that never resolve
  AllowKeyless,    \* keyless enqueue (favorites auto-download) enabled
  AllowBulk,       \* bulk pause/resume/delete-completed enabled
  AllowUserOps,    \* single-row cancel/pause/resume/retry/redownload/delete enabled
  \* ---- faithful = the values in MC.cfg; others are mutants/fixes ----
  GuardPaused,     \* claim SQL `paused = 0` (queue.ts:340)
  GuardCAS,        \* transition CAS + assertJobTransition (queue.ts:535,376)
  AtomicClaim,     \* claim is one BEGIN IMMEDIATE txn (queue.ts:397)
  RecoverOnBoot,   \* recoverOnOpen: true (assembly.ts:679)
  LedgerFirst,     \* MUTANT: ledger write before finalize
  WatchdogWired,   \* HYPOTHETICAL naive stale-claim watchdog (running->retry)
  FixCancel,       \* FIX: re-check row state before finalize/ledger
  FixMissingRow,   \* FIX: applyOutcome swallows "target not found"
  FixLaneDeadline  \* FIX (story 48, F6): LaneRunner stall watchdog with abort + fence

J == 1..MaxJobs
BASE == << >>
NOKEY == <<0>>
LiveSt == {"queued", "running", "retry"}
TermSt == {"done", "failed", "cancelled"}
\* TRANSITIONS (lanes.ts:13-20) + row creation + DELETE (queue.ts:513)
Legal == { <<"queued","running">>, <<"queued","cancelled">>,
           <<"running","retry">>, <<"running","done">>, <<"running","failed">>,
           <<"running","cancelled">>, <<"retry","running">>, <<"retry","cancelled">>,
           <<"none","queued">> }
         \cup { <<s, "deleted">> : s \in LiveSt \cup TermSt }

\* worker program counters (await boundaries + crash-splittable sync steps)
AsyncPc == {"pacer", "hooks", "run", "pack", "disp", "apply"}
SyncPc  == {"fin", "rec", "ledg", "prog"}

VARIABLES
  db,        \* [J -> row record]
  file, lib, ledger, urm,  \* per chapter: file at final path, library_files row,
                           \* downloaded_chapters entry, user/operator removed it
  pc, wj, reg, tok, out, hung,  \* per worker
  up, draining,
  crashes, sigterms, netF, stF, apiN, opN, hangN,
  effCancel, delCrash, everCrash

vars == <<db, file, lib, ledger, urm, pc, wj, reg, tok, out, hung, up, draining,
          crashes, sigterms, netF, stF, apiN, opN, hangN, effCancel, delCrash, everCrash>>

Row == [st: {"none","deleted"} \cup LiveSt \cup TermSt, ch: Chapters,
        key: Seq(Nat), p: BOOLEAN, h: BOOLEAN, att: Nat, due: BOOLEAN, path: BOOLEAN]

EmptyRow == [st |-> "none", ch |-> CHOOSE c \in Chapters : TRUE, key |-> NOKEY,
             p |-> FALSE, h |-> FALSE, att |-> 0, due |-> TRUE, path |-> FALSE]

TypeOK ==
  /\ db \in [J -> Row]
  /\ pc \in [Workers -> {"idle", "claiming"} \cup AsyncPc \cup SyncPc]
  /\ wj \in [Workers -> 0..MaxJobs]
  /\ reg \in [Workers -> BOOLEAN] /\ tok \in [Workers -> BOOLEAN]
  /\ out \in [Workers -> {"none","done","retry","failed"}]
  /\ hung \in [Workers -> BOOLEAN]

Exists(d, j) == d[j].st \notin {"none", "deleted"}
Live(d, j) == d[j].st \in LiveSt
KeyRows(d, c, k) == {j \in J : Exists(d, j) /\ d[j].ch = c /\ d[j].key = k}
Free(d) == {j \in J : d[j].st = "none"}
Min(S) == CHOOSE x \in S : \A y \in S : x <= y

\* queue.ts:420-429 INSERT ... 'queued' (paused from opts)
Ins(d, c, k, p) ==
  IF Free(d) = {} THEN d   \* guarded by callers (enough free ids); never taken
  ELSE LET j == Min(Free(d)) IN
       [d EXCEPT ![j] = [st |-> "queued", ch |-> c, key |-> k, p |-> p, h |-> p,
                         att |-> 0, due |-> TRUE, path |-> FALSE]]

\* download-lane.ts:295-321 enqueueChained: probe <key>#1..#NMax
RECURSIVE Probe(_, _, _, _)
Probe(d, c, base, n) ==
  IF n > NMax \/ Len(base) >= MaxDepth THEN d          \* 409 chain exhausted (A7)
  ELSE LET k == Append(base, n)
           r == KeyRows(d, c, k) IN
       IF r = {} THEN Ins(d, c, k, FALSE)              \* 314: fresh row (paused NOT passed)
       ELSE IF \E x \in r : Live(d, x) THEN d          \* 309: live chained row replays
       ELSE Probe(d, c, base, n + 1)                   \* 312: terminal -> next slot

EnqChained(d, c, base) ==
  IF base = NOKEY THEN Ins(d, c, NOKEY, FALSE)         \* 299-301: keyless -> always fresh
  ELSE Probe(d, c, base, 1)

\* download-lane.ts:257-292 createDownload (queue.ts:409-418 replay by key)
Create(d, c, k, p) ==
  IF k = NOKEY THEN Ins(d, c, NOKEY, p)
  ELSE LET r == KeyRows(d, c, k) IN
       IF r = {} THEN Ins(d, c, k, p)                  \* key unused (or its row DELETED)
       ELSE IF \E x \in r : Live(d, x) THEN d          \* 278: live replay
       ELSE EnqChained(d, c, k)                        \* 281: terminal -> chain

\* download-lane.ts:446-457 reenqueue: chain off the ROW'S OWN key
Reenq(d, j) == EnqChained(d, d[j].ch, d[j].key)

\* queue.ts:529-567 / 569 cancel = transition(->cancelled) (live rows only)
CancelRow(d, j) == [d EXCEPT ![j].st = "cancelled", ![j].due = TRUE]
HoldRow(d, j)   == [d EXCEPT ![j].p = TRUE, ![j].h = TRUE]
ResumeRow(d, j) == [d EXCEPT ![j].p = FALSE]
DeleteRow(d, j) == [d EXCEPT ![j].st = "deleted"]

\* ---- single-row API actions (download-lane.ts:384-523) as pure db ops ----
\* each returns d unchanged when the code answers 404/409
OpCancel(d, j) == IF Live(d, j) THEN CancelRow(d, j) ELSE d                 \* 384-396
OpPause(d, j) ==                                                            \* 465-477
  IF d[j].st = "queued" THEN HoldRow(d, j)
  ELSE IF d[j].st \in {"running", "retry"} THEN CancelRow(d, j) ELSE d
OpResume(d, j) ==                                                           \* 478-487
  IF d[j].st = "queued" THEN ResumeRow(d, j)
  ELSE IF d[j].st = "cancelled" THEN Reenq(d, j) ELSE d
OpRetry(d, j) == IF d[j].st = "failed" THEN Reenq(d, j) ELSE d               \* 488-493
OpRedownload(d, j) == IF d[j].st = "done" THEN Reenq(d, j) ELSE d            \* 494-499

\* ---- bulk (download-lane.ts:532-575) over the list snapshot, sequential ----
Orderings(S) == {f \in [1..Cardinality(S) -> S] : \A a, b \in 1..Cardinality(S) : a # b => f[a] # f[b]}
RECURSIVE FoldResume(_, _, _)
FoldResume(d, snap, sq) ==
  IF Len(sq) = 0 THEN d
  ELSE LET j == Head(sq)
           d2 == IF snap[j].st = "queued" /\ snap[j].p THEN ResumeRow(d, j)
                 ELSE IF snap[j].st = "cancelled" THEN Reenq(d, j) ELSE d
       IN FoldResume(d2, snap, Tail(sq))
BulkPauseOp(d) ==
  [j \in J |-> IF d[j].st = "queued" /\ ~d[j].p THEN [d[j] EXCEPT !.p = TRUE, !.h = TRUE]
               ELSE IF d[j].st \in {"running", "retry"} THEN [d[j] EXCEPT !.st = "cancelled"]
               ELSE d[j]]
BulkDeleteDoneOp(d) == [j \in J |-> IF d[j].st = "done" THEN [d[j] EXCEPT !.st = "deleted"] ELSE d[j]]

\* ActiveDownloadRegistry.cancel (579-598): only REGISTERED runs see it
\* (registered at 799 after pacer+hooks, unregistered at 801 after run()).
TokAfter(d, d2) ==
  [w \in Workers |-> tok[w] \/ (reg[w] /\ wj[w] # 0 /\ d[wj[w]].st = "running"
                                      /\ d2[wj[w]].st \in {"cancelled", "deleted"})]

Busy == \E w \in Workers : pc[w] \in SyncPc

ApiPre == up /\ ~Busy /\ apiN < MaxApi

\* fresh ids needed by an op (guard so the model never silently drops an insert)
NeedIds(n) == Cardinality(Free(db)) >= n

ApiStep(d2) ==
  /\ d2 # db
  /\ db' = d2
  /\ tok' = TokAfter(db, d2)
  /\ apiN' = apiN + 1
  /\ UNCHANGED <<file, lib, ledger, urm, pc, wj, reg, out, hung, up, draining,
                 crashes, sigterms, netF, stF, opN, hangN, effCancel, delCrash, everCrash>>

\* Keyed create = POST /api/jobs/download{,/batch} with idempotencyKey (app.ts:1211,1280).
\* Keyless create = favorites auto-download (engine.ts:183 -> assembly.ts:1028, no key).
\* The favorites engine enqueues a given new chapter ONCE (engine.ts:198 dual-writes it as
\* downloaded immediately), so a keyless create is only enabled while no keyless row was
\* ever created for the chapter — duplicates found below therefore come from the lifecycle
\* (resume/chain), not from a trivially repeated keyless POST (which the code never dedupes).
ApiCreate ==
  /\ ApiPre
  /\ \E c \in Chapters, k \in IF AllowKeyless THEN {BASE, NOKEY} ELSE {BASE}, p \in BOOLEAN :
       /\ (k = NOKEY => ~\E j \in J : db[j].st # "none" /\ db[j].ch = c /\ db[j].key = NOKEY)
       /\ ApiStep(Create(db, c, k, p))

ApiSingle ==
  /\ AllowUserOps /\ ApiPre
  /\ \E j \in J : Exists(db, j) /\
       \E d2 \in {OpCancel(db, j), OpPause(db, j), OpResume(db, j),
                  OpRetry(db, j), OpRedownload(db, j)} : ApiStep(d2)

\* remove (505-523): any state; running -> cancelRunning first; data:true
\* deletes the artifact at progress.libraryPath (file + library_files row,
\* store.ts:779-797) — the downloaded_chapters ledger is NOT touched.
ApiRemove ==
  /\ AllowUserOps /\ ApiPre
  /\ \E j \in J, data \in BOOLEAN : Exists(db, j) /\
       LET c == db[j].ch
           kill == data /\ db[j].path IN
       /\ db' = DeleteRow(db, j)
       /\ tok' = TokAfter(db, DeleteRow(db, j))
       /\ file' = IF kill THEN [file EXCEPT ![c] = FALSE] ELSE file
       /\ lib' = IF kill THEN [lib EXCEPT ![c] = FALSE] ELSE lib
       /\ urm' = IF kill THEN [urm EXCEPT ![c] = TRUE] ELSE urm
       /\ apiN' = apiN + 1
       /\ UNCHANGED <<ledger, pc, wj, reg, out, hung, up, draining, crashes, sigterms,
                      netF, stF, opN, hangN, effCancel, delCrash, everCrash>>

ApiBulk ==
  /\ AllowBulk /\ ApiPre
  /\ LET cancelled == {j \in J : db[j].st = "cancelled"} IN
     \/ ApiStep(BulkPauseOp(db))
     \/ ApiStep(BulkDeleteDoneOp(db))
     \/ /\ NeedIds(Cardinality(cancelled))
        /\ \E sq \in Orderings({j \in J : Exists(db, j)}) :
             ApiStep(FoldResume(db, db, [i \in 1..Len(sq) |-> sq[i]]))

\* operator removes/moves the library file by hand (reconcile.ts territory)
OperatorRemoveFile ==
  /\ opN < MaxOpFile /\ \E c \in Chapters : file[c]
  /\ \E c \in Chapters : file[c] /\ file' = [file EXCEPT ![c] = FALSE] /\ urm' = [urm EXCEPT ![c] = TRUE]
  /\ opN' = opN + 1
  /\ UNCHANGED <<db, lib, ledger, pc, wj, reg, tok, out, hung, up, draining, crashes, sigterms,
                 netF, stF, apiN, hangN, effCancel, delCrash, everCrash>>

\* ---------------------------- lane runner ----------------------------------
Claimable(d, j) ==
  /\ d[j].st \in {"queued", "retry"}
  /\ (~GuardPaused \/ ~d[j].p)
  /\ (d[j].st = "queued" \/ d[j].due)

\* queue.ts:837 claim (330-346 single UPDATE...RETURNING under BEGIN IMMEDIATE)
\* + handler start up to the first await (download-lane.ts:719-754), A1.
Claim(w) ==
  /\ up /\ ~draining /\ ~Busy /\ pc[w] = "idle" /\ ~hung[w]
  /\ \E j \in J :
       /\ Claimable(db, j)
       /\ wj' = [wj EXCEPT ![w] = j]
       /\ IF AtomicClaim
          THEN /\ db' = [db EXCEPT ![j].st = "running", ![j].att = @ + 1, ![j].due = TRUE]
               /\ pc' = [pc EXCEPT ![w] = "pacer"]
          ELSE /\ db' = db                            \* MUTANT: SELECT now, UPDATE later
               /\ pc' = [pc EXCEPT ![w] = "claiming"]
  /\ reg' = [reg EXCEPT ![w] = FALSE] /\ tok' = [tok EXCEPT ![w] = FALSE]
  /\ out' = [out EXCEPT ![w] = "none"]
  /\ UNCHANGED <<file, lib, ledger, urm, hung, up, draining, crashes, sigterms, netF, stF,
                 apiN, opN, hangN, effCancel, delCrash, everCrash>>

\* MUTANT second half of a non-atomic claim (other claimers interleave):
ClaimCommit(w) ==
  /\ up /\ ~Busy /\ pc[w] = "claiming"
  /\ db' = [db EXCEPT ![wj[w]].st = "running", ![wj[w]].att = @ + 1]
  /\ pc' = [pc EXCEPT ![w] = "pacer"]
  /\ UNCHANGED <<file, lib, ledger, urm, wj, reg, tok, out, hung, up, draining, crashes, sigterms,
                 netF, stF, apiN, opN, hangN, effCancel, delCrash, everCrash>>

Go(w, p) == pc' = [pc EXCEPT ![w] = p]
Out(w, o) == out' = [out EXCEPT ![w] = o]

WPre(w) == up /\ ~hung[w] /\ (pc[w] \in SyncPc \/ ~Busy)

UW == <<file, lib, ledger, urm, wj, hung, up, draining, crashes, sigterms, apiN, opN, hangN,
        effCancel, delCrash, everCrash>>

\* 754 await pacer.acquire -> 764 await createHooks -> 799 register (sync)
Pacer(w) ==
  /\ WPre(w) /\ pc[w] = "pacer" /\ Go(w, "hooks")
  /\ UNCHANGED <<db, reg, tok, out, netF, stF>> /\ UNCHANGED UW
Hooks(w) ==
  /\ WPre(w) /\ pc[w] = "hooks"
  /\ \/ /\ Go(w, "run") /\ reg' = [reg EXCEPT ![w] = TRUE]          \* 764 ok, 799 register
        /\ UNCHANGED <<netF, out>>
     \/ /\ netF < MaxNetFail /\ netF' = netF + 1                     \* module load / engine error
        /\ Out(w, "failed") /\ Go(w, "apply") /\ UNCHANGED reg      \* hooks undefined: no dispose
  /\ UNCHANGED <<db, tok, stF>> /\ UNCHANGED UW

\* 800 runner.run() resolves; 801 unregister; 804-846 (sync) verdict + 846 setProgress
Run(w) ==
  /\ WPre(w) /\ pc[w] = "run"
  /\ reg' = [reg EXCEPT ![w] = FALSE]
  /\ LET gone == db[wj[w]].st = "deleted" IN   \* 846 setProgress -> publish throws "vanished"
     \/ /\ Out(w, IF gone THEN "failed" ELSE "none")                \* 284 all images 'D' -> done
        /\ Go(w, IF gone THEN "disp" ELSE "pack")                   \*   (even if cancelled: 284 precedes 287)
        /\ UNCHANGED <<netF, stF>>
     \/ /\ tok[w] /\ Out(w, "failed") /\ Go(w, "disp")              \* 287 cancelled -> 808 failed(no-op)
        /\ UNCHANGED <<netF, stF>>
     \/ /\ ~tok[w] /\ netF < MaxNetFail /\ netF' = netF + 1         \* A4 image failures -> 818 retry
        /\ Out(w, "retry") /\ Go(w, "disp") /\ UNCHANGED stF
     \/ /\ ~tok[w] /\ netF < MaxNetFail /\ netF' = netF + 1         \* A4 no pages / anti-bot -> 823 failed
        /\ Out(w, "failed") /\ Go(w, "disp") /\ UNCHANGED stF
     \/ /\ stF < MaxStoreFail /\ stF' = stF + 1                     \* writeMarkers ENOSPC (281) throws
        /\ Out(w, "failed") /\ Go(w, "disp") /\ UNCHANGED netF
  /\ UNCHANGED <<db, tok>> /\ UNCHANGED UW

\* 928 await pack
Pack(w) ==
  /\ WPre(w) /\ pc[w] = "pack"
  /\ \/ /\ Go(w, IF LedgerFirst THEN "ledg" ELSE "fin") /\ UNCHANGED <<out, stF>>
     \/ /\ stF < MaxStoreFail /\ stF' = stF + 1 /\ Out(w, "failed") /\ Go(w, "disp")
  /\ UNCHANGED <<db, reg, tok, netF>> /\ UNCHANGED UW

Dead(j) == db[j].st \in {"cancelled", "deleted"}
\* FIX hypothesis: abort (outcome failed) when the row is no longer running
FixAbort(w) == FixCancel /\ db[wj[w]].st # "running"

USync == <<db, lib, ledger, urm, reg, tok, wj, hung, up, draining, crashes, sigterms, netF, apiN,
           opN, hangN, delCrash, everCrash>>

\* 943 library.finalize (atomic commit rename, finalize.ts:189)
Fin(w) ==
  /\ WPre(w) /\ pc[w] = "fin"
  /\ IF FixAbort(w) THEN Out(w, "failed") /\ Go(w, "disp") /\ UNCHANGED <<file, stF, effCancel>>
     ELSE (\/ /\ file' = [file EXCEPT ![db[wj[w]].ch] = TRUE]
              /\ Go(w, IF LedgerFirst THEN "prog" ELSE "rec")
              /\ effCancel' = (effCancel \/ Dead(wj[w]))
              /\ UNCHANGED <<out, stF>>
           \/ /\ stF < MaxStoreFail /\ stF' = stF + 1 /\ Out(w, "failed") /\ Go(w, "disp")
              /\ UNCHANGED <<file, effCancel>>)
  /\ UNCHANGED <<db, lib, ledger, urm, reg, tok, wj, hung, up, draining, crashes, sigterms, netF,
                 apiN, opN, hangN, delCrash, everCrash>>

\* 950 recordLibraryFile (library_files upsert)
Rec(w) ==
  /\ WPre(w) /\ pc[w] = "rec"
  /\ \/ /\ lib' = [lib EXCEPT ![db[wj[w]].ch] = TRUE] /\ Go(w, "ledg") /\ UNCHANGED <<out, stF>>
     \/ /\ stF < MaxStoreFail /\ stF' = stF + 1 /\ Out(w, "failed") /\ Go(w, "disp") /\ UNCHANGED lib
  /\ UNCHANGED <<db, file, ledger, urm, reg, tok, wj, hung, up, draining, crashes, sigterms, netF,
                 apiN, opN, hangN, effCancel, delCrash, everCrash>>

\* 964 completeChapter (downloaded_chapters + favorite side, one txn)
Ledg(w) ==
  /\ WPre(w) /\ pc[w] = "ledg"
  /\ \/ /\ ledger' = [ledger EXCEPT ![db[wj[w]].ch] = TRUE]
        /\ effCancel' = (effCancel \/ Dead(wj[w]))
        /\ lib' = IF LedgerFirst THEN [lib EXCEPT ![db[wj[w]].ch] = TRUE] ELSE lib
        /\ Go(w, IF LedgerFirst THEN "fin" ELSE "prog") /\ UNCHANGED <<out, stF>>
     \/ /\ stF < MaxStoreFail /\ stF' = stF + 1 /\ Out(w, "failed") /\ Go(w, "disp")
        /\ UNCHANGED <<ledger, lib, effCancel>>
  /\ UNCHANGED <<db, file, urm, reg, tok, wj, hung, up, draining, crashes, sigterms, netF,
                 apiN, opN, hangN, delCrash, everCrash>>

\* 974 setProgress{libraryPath} (publish throws if the row vanished) -> 1005 return done
Prog(w) ==
  /\ WPre(w) /\ pc[w] = "prog"
  /\ LET j == wj[w] IN
     IF db[j].st = "deleted"
     THEN Out(w, "failed") /\ db' = db                    \* 1006 catch -> failed net
     ELSE Out(w, "done") /\ db' = [db EXCEPT ![j].path = TRUE]
  /\ Go(w, "disp")
  /\ UNCHANGED <<file, lib, ledger, urm, reg, tok, wj, hung, up, draining, crashes, sigterms,
                 netF, stF, apiN, opN, hangN, effCancel, delCrash, everCrash>>

\* 1015 await hooks.dispose()
Disp(w) ==
  /\ WPre(w) /\ pc[w] = "disp" /\ Go(w, "apply")
  /\ UNCHANGED <<db, reg, tok, out, netF, stF>> /\ UNCHANGED UW

ResetWorkers ==
  /\ pc' = [w \in Workers |-> "idle"] /\ wj' = [w \in Workers |-> 0]
  /\ reg' = [w \in Workers |-> FALSE] /\ tok' = [w \in Workers |-> FALSE]
  /\ out' = [w \in Workers |-> "none"] /\ hung' = [w \in Workers |-> FALSE]

\* queue.ts:849 applyOutcome (871-917) after runSlot 844
Apply(w) ==
  /\ WPre(w) /\ pc[w] = "apply"
  /\ LET j == wj[w]
         o == out[w]
         tgt == IF o = "done" THEN "done"
                ELSE IF o = "retry" THEN (IF db[j].att < MaxAttempts THEN "retry" ELSE "failed")
                ELSE "failed" IN
     IF db[j].st = "deleted" /\ ~FixMissingRow
     THEN \* transition(): "transition target not found" is a plain Error (531-533),
          \* rethrown at 911-912, re-thrown again from runSlot's catch (860), the
          \* runSlot promise rejects, nothing awaits loopPromises -> Node default
          \* unhandledRejection -> process exits.
          /\ delCrash' = TRUE /\ up' = FALSE /\ everCrash' = TRUE
          /\ ResetWorkers
          /\ UNCHANGED <<db>>
     ELSE /\ db' = IF db[j].st = "running" \/ (~GuardCAS /\ db[j].st # "deleted")
                   THEN [db EXCEPT ![j].st = tgt, ![j].due = (tgt # "retry")]
                   ELSE db                                  \* 911-915 benign race swallowed
          /\ pc' = [pc EXCEPT ![w] = "idle"] /\ wj' = [wj EXCEPT ![w] = 0]
          /\ out' = [out EXCEPT ![w] = "none"]
          /\ UNCHANGED <<reg, tok, hung, up, delCrash, everCrash>>
  /\ UNCHANGED <<file, lib, ledger, urm, draining, crashes, sigterms, netF, stF, apiN, opN, hangN,
                 effCancel>>

\* a handler await that never resolves (dead peer without timeout, stuck dispose)
Hang(w) ==
  /\ up /\ hangN < MaxHang /\ ~hung[w] /\ pc[w] \in {"pacer", "hooks", "run", "disp"}
  /\ hung' = [hung EXCEPT ![w] = TRUE] /\ hangN' = hangN + 1
  /\ UNCHANGED <<db, file, lib, ledger, urm, pc, wj, reg, tok, out, up, draining, crashes, sigterms,
                 netF, stF, apiN, opN, effCancel, delCrash, everCrash>>

\* HYPOTHETICAL watchdog over staleRunningJobs (queue.ts:674 — NOT wired in
\* production, no caller exists): stale running row -> retry; the stale
\* handler may later wake up (it was only slow).
Watchdog ==
  /\ WatchdogWired /\ up /\ ~Busy
  /\ \E w \in Workers : hung[w] /\ db[wj[w]].st = "running" /\
        db' = [db EXCEPT ![wj[w]].st = "retry", ![wj[w]].due = TRUE]
  /\ UNCHANGED <<file, lib, ledger, urm, pc, wj, reg, tok, out, hung, up, draining, crashes,
                 sigterms, netF, stF, apiN, opN, hangN, effCancel, delCrash, everCrash>>
Wake(w) ==
  /\ WatchdogWired /\ up /\ hung[w] /\ hung' = [hung EXCEPT ![w] = FALSE]
  /\ UNCHANGED <<db, file, lib, ledger, urm, pc, wj, reg, tok, out, up, draining, crashes, sigterms,
                 netF, stF, apiN, opN, hangN, effCancel, delCrash, everCrash>>

\* FIX (story 48, JobLifecycle F6): the LaneRunner stall watchdog
\* (queue.ts LaneRunner runSlot, `stallTimeoutMs`). A handler that reports no
\* progress for the bound is ABORTED (ctx.signal; the download lane treats it
\* like a cancel: runner.cancel + every side-effecting step re-checks
\* stillRunning(), which is false from then on) and FENCED (its later outcome
\* and setProgress calls are dropped). The runner applies its own outcome
\* (retry while attempts remain, else failed worker_stalled) and frees the
\* slot. The timer fires at an await only (a sync block cannot be
\* interrupted), slow-but-alive handlers included. The fenced handler is not
\* kept in the model: once aborted it reaches no side-effecting step (the
\* fence), so dropping it loses no behaviour; a hung one never wakes at all.
LaneDeadline(w) ==
  /\ FixLaneDeadline /\ up /\ ~Busy
  /\ pc[w] \in {"pacer", "hooks", "run", "pack", "disp"}
  /\ LET j == wj[w]
         tgt == IF db[j].att < MaxAttempts THEN "retry" ELSE "failed" IN
     db' = IF db[j].st = "running"
           THEN [db EXCEPT ![j].st = tgt, ![j].due = (tgt # "retry")]
           ELSE db                                  \* cancelled/deleted meanwhile: lost race
  /\ pc' = [pc EXCEPT ![w] = "idle"] /\ wj' = [wj EXCEPT ![w] = 0]
  /\ out' = [out EXCEPT ![w] = "none"] /\ reg' = [reg EXCEPT ![w] = FALSE]
  /\ tok' = [tok EXCEPT ![w] = FALSE] /\ hung' = [hung EXCEPT ![w] = FALSE]
  /\ UNCHANGED <<file, lib, ledger, urm, up, draining, crashes, sigterms, netF, stF, apiN, opN,
                 hangN, effCancel, delCrash, everCrash>>

\* process death at ANY step boundary (kill -9, OOM, power, drain timeout)
Crash ==
  /\ up /\ crashes < MaxCrash
  /\ up' = FALSE /\ crashes' = crashes + 1 /\ everCrash' = TRUE
  /\ ResetWorkers
  /\ UNCHANGED <<db, file, lib, ledger, urm, draining, sigterms, netF, stF, apiN, opN, hangN,
                 effCancel, delCrash>>

\* SIGTERM drain (runtime-entry.ts drain -> assembly.ts:1325 lane.stop()):
\* stop claiming; in-flight handlers settle; exit when idle. A drain that
\* times out is a Crash.
Sigterm ==
  /\ up /\ ~draining /\ sigterms < MaxSigterm
  /\ draining' = TRUE /\ sigterms' = sigterms + 1
  /\ UNCHANGED <<db, file, lib, ledger, urm, pc, wj, reg, tok, out, hung, up, crashes, netF, stF,
                 apiN, opN, hangN, effCancel, delCrash, everCrash>>
DrainExit ==
  /\ up /\ draining /\ \A w \in Workers : pc[w] = "idle"
  /\ up' = FALSE /\ ResetWorkers
  /\ UNCHANGED <<db, file, lib, ledger, urm, draining, crashes, sigterms, netF, stF, apiN, opN,
                 hangN, effCancel, delCrash, everCrash>>

\* boot: new SqliteJobQueue({recoverOnOpen:true}) -> recoverOrphans (378-381):
\* EVERY running row -> retry (next_attempt_at already NULL from the claim)
Restart ==
  /\ ~up /\ up' = TRUE /\ draining' = FALSE
  /\ db' = IF RecoverOnBoot
           THEN [j \in J |-> IF db[j].st = "running" THEN [db[j] EXCEPT !.st = "retry", !.due = TRUE]
                             ELSE db[j]]
           ELSE db
  /\ UNCHANGED <<file, lib, ledger, urm, pc, wj, reg, tok, out, hung, crashes, sigterms, netF, stF,
                 apiN, opN, hangN, effCancel, delCrash, everCrash>>

\* time passes: a backing-off retry row's next_attempt_at elapses
Tick ==
  /\ up /\ \E j \in J : db[j].st = "retry" /\ ~db[j].due /\ db' = [db EXCEPT ![j].due = TRUE]
  /\ UNCHANGED <<file, lib, ledger, urm, pc, wj, reg, tok, out, hung, up, draining, crashes,
                 sigterms, netF, stF, apiN, opN, hangN, effCancel, delCrash, everCrash>>

WorkerStep(w) == Pacer(w) \/ Hooks(w) \/ Run(w) \/ Pack(w) \/ Fin(w) \/ Rec(w) \/ Ledg(w)
                 \/ Prog(w) \/ Disp(w) \/ Apply(w) \/ ClaimCommit(w) \/ LaneDeadline(w)

Init ==
  /\ db = [j \in J |-> EmptyRow]
  /\ file = [c \in Chapters |-> FALSE] /\ lib = [c \in Chapters |-> FALSE]
  /\ ledger = [c \in Chapters |-> FALSE] /\ urm = [c \in Chapters |-> FALSE]
  /\ pc = [w \in Workers |-> "idle"] /\ wj = [w \in Workers |-> 0]
  /\ reg = [w \in Workers |-> FALSE] /\ tok = [w \in Workers |-> FALSE]
  /\ out = [w \in Workers |-> "none"] /\ hung = [w \in Workers |-> FALSE]
  /\ up = TRUE /\ draining = FALSE
  /\ crashes = 0 /\ sigterms = 0 /\ netF = 0 /\ stF = 0 /\ apiN = 0 /\ opN = 0 /\ hangN = 0
  /\ effCancel = FALSE /\ delCrash = FALSE /\ everCrash = FALSE

Env == ApiCreate \/ ApiSingle \/ ApiRemove \/ ApiBulk \/ OperatorRemoveFile
       \/ Crash \/ Sigterm \/ (\E w \in Workers : Hang(w) \/ Wake(w)) \/ Watchdog

Next == Env \/ Restart \/ Tick \/ DrainExit
        \/ \E w \in Workers : Claim(w) \/ WorkerStep(w)

Fairness ==
  /\ WF_vars(Restart) /\ WF_vars(Tick) /\ WF_vars(DrainExit)
  /\ \A w \in Workers : WF_vars(Claim(w)) /\ WF_vars(WorkerStep(w))
  \* the watchdog timer fires once a hung worker has been hung long enough
  /\ \A w \in Workers : WF_vars(hung[w] /\ LaneDeadline(w))

Spec == Init /\ [][Next]_vars
FairSpec == Spec /\ Fairness

-----------------------------------------------------------------------------
\* ------------------------------ SAFETY ------------------------------------
Active(w) == pc[w] # "idle"

\* S1 a job is never held by two workers
NoDoubleClaim ==
  \A v, w \in Workers : (v # w /\ Active(v) /\ Active(w)) => wj[v] # wj[w]

\* S2 paused rows are never claimed (a running row never carries the hold)
PausedNeverClaimed == \A j \in J : db[j].st = "running" => ~db[j].p

\* S3 state changes only along TRANSITIONS (+create, +delete); terminal absorbing
TransitionsLegal ==
  [][\A j \in J : db'[j].st # db[j].st => <<db[j].st, db'[j].st>> \in Legal]_vars

\* S4 recovery never loses a non-terminal job and never resurrects a terminal one
RecoveryPreserves ==
  [][(~up /\ up') => \A j \in J : (Live(db, j) <=> Live(db', j))
                                  /\ (db[j].st \in TermSt => db'[j].st = db[j].st)]_vars

\* S5 done => ledger row, and the file is at the final path unless a user/operator removed it
DoneImpliesLedger ==
  \A j \in J : db[j].st = "done" => ledger[db[j].ch] /\ (file[db[j].ch] \/ urm[db[j].ch])

\* S6 ledger row => file + library_files row (unless removed by user/operator)
LedgerImpliesFile == \A c \in Chapters : (ledger[c] /\ ~urm[c]) => (file[c] /\ lib[c])

\* S7 key uniqueness (UNIQUE idempotency_key) — sanity of the db model
KeyUnique == \A i, j \in J : (i # j /\ Exists(db, i) /\ Exists(db, j) /\ db[i].ch = db[j].ch
                              /\ db[i].key = db[j].key /\ db[i].key # NOKEY) => FALSE

\* ---- properties the FAITHFUL model violates (findings) ----
\* F1 cancel wins: no file/ledger write by a handler whose row is already cancelled/deleted
NoEffectAfterCancel == ~effCancel
\* F2 deleting a running job never takes the process down
NoDeleteCrash == ~delCrash
\* F3 one live job per idempotency-key lineage (base key and its # chain)
AtMostOneLiveKeyed ==
  \A c \in Chapters : Cardinality({j \in J : Live(db, j) /\ db[j].ch = c /\ db[j].key # NOKEY}) <= 1
\* F4 one live job per chapter (incl. keyless favorites/bulk-resume rows)
AtMostOneLivePerChapter ==
  \A c \in Chapters : Cardinality({j \in J : Live(db, j) /\ db[j].ch = c}) <= 1
\* F4 one live KEYLESS (favorites) job per chapter — broken by non-idempotent resume
AtMostOneLiveKeyless ==
  \A c \in Chapters : Cardinality({j \in J : Live(db, j) /\ db[j].ch = c /\ db[j].key = NOKEY}) <= 1
\* F5 no two handlers in flight for the same chapter (shared work dir)
NoConcurrentChapterRuns ==
  \A v, w \in Workers : (v # w /\ Active(v) /\ Active(w) /\ wj[v] # 0 /\ wj[w] # 0)
                         => db[wj[v]].ch # db[wj[w]].ch
\* F7 no library file left without a library_files/ledger row once nothing is in flight
NoOrphanArtifact ==
  \A c \in Chapters :
     (file[c] /\ ~lib[c] /\ (\A j \in J : ~(Live(db, j) /\ db[j].ch = c))
      /\ (\A w \in Workers : ~Active(w))) => FALSE

\* ------------------------------ LIVENESS ----------------------------------
\* L1 no job stuck running (after crash/restart or otherwise)
NoStuckRunning == \A j \in J : (db[j].st = "running") ~> (db[j].st # "running")
\* L2 every non-paused queued/retry job eventually becomes terminal (or deleted/paused)
EventuallyTerminal ==
  \A j \in J : (Live(db, j) /\ ~db[j].p) ~> (~Live(db, j) \/ db[j].p)

\* L3 happy path (no failures, no user actions besides the create): done + file + ledger
HappyDone == \A j \in J : (db[j].st = "queued" /\ ~db[j].p) ~>
                (db[j].st = "done" /\ file[db[j].ch] /\ lib[db[j].ch] /\ ledger[db[j].ch])

\* --------------------------- REACHABILITY WITNESSES -----------------------
\* (each Not* invariant MUST be violated in its MC_witness_*.cfg)
DoneWithFile(j) == db[j].st = "done" /\ file[db[j].ch] /\ lib[db[j].ch] /\ ledger[db[j].ch]
NotDone == ~\E j \in J : DoneWithFile(j)
NotDoneAfterRetry == ~\E j \in J : DoneWithFile(j) /\ db[j].att >= 2 /\ ~everCrash
NotDoneAfterCrash == ~\E j \in J : DoneWithFile(j) /\ everCrash /\ db[j].att >= 2
NotCleanCancel == ~\E j \in J : db[j].st = "cancelled" /\ \A c \in Chapters : ~file[c] /\ ~ledger[c]
                                /\ \A w \in Workers : ~Active(w)
NotResumedDone == ~\E i, j \in J : db[i].st = "cancelled" /\ Len(db[j].key) = 1 /\ db[j].key # NOKEY
                                   /\ DoneWithFile(j)
NotPausedThenDone == ~\E j \in J : DoneWithFile(j) /\ db[j].h
NotRedownloaded == ~\E i, j \in J : i # j /\ DoneWithFile(i) /\ DoneWithFile(j)
NotFailedExhausted == ~\E j \in J : db[j].st = "failed" /\ db[j].att = MaxAttempts
\* story 48: the watchdog freed a hung slot and the job still completed
NotDoneAfterStall == ~\E j \in J : DoneWithFile(j) /\ hangN > 0
NotParallel == ~\E v, w \in Workers : v # w /\ pc[v] = "run" /\ pc[w] = "run"
=============================================================================
