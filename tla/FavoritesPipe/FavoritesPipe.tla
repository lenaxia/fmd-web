---------------------------- MODULE FavoritesPipe ----------------------------
(***************************************************************************)
(* fmd-web FAVORITES CHECK PIPELINE                                        *)
(*   scheduler -> checkFavorite (link-keyed diff) -> inbox + auto-download *)
(*   -> download lane -> downloaded_chapters ledger; webhook sweep digest. *)
(*                                                                         *)
(* Code modelled (server/src):                                             *)
(*   jobs/favorites/scheduler.ts   FavoriteScheduler (whole file)          *)
(*   jobs/favorites/engine.ts      checkFavorite :119-203, dualWrite :264  *)
(*   jobs/favorites/do-check.ts, diff.ts  (diff = link set difference)     *)
(*   runtime/favorites-service.ts  checkNow :118, checkMissing :136,       *)
(*                                 checkBatch :147, cancelBatch :201,      *)
(*                                 create/update/remove :76-116            *)
(*   runtime/assembly.ts  booted/getInfo 503 :515-622, hostPacer :914,     *)
(*                        lane start :965, scheduler wiring :1024-1113,    *)
(*                        inbox purge :732-745, dispose :1319             *)
(*   runtime/inbox.ts     record (INSERT .. ON CONFLICT DO NOTHING) :196,  *)
(*                        acknowledge :233, caughtUp :246, purge :250      *)
(*   jobs/host-pacing.ts  token bucket, FIFO pump :124-207                 *)
(*   runtime/download-lane.ts  RuntimeJobService.createDownload :257       *)
(*                        (drops input.mangaKey!), lane handler :719-1018  *)
(*   jobs/queue/queue.ts  recoverOrphans running->retry :378, LaneRunner   *)
(*                        claim loop :836, applyOutcome :871 (maxAttempts) *)
(*   jobs/library/store.ts upsertFavorite :391 (FULL-ROW overwrite),       *)
(*                        setDownloadedChapters :351, completeChapter :464 *)
(*   webhook/sweep.ts (SweepAccumulator), webhook/digest.ts (coalescer)    *)
(* Story 31 phase 2: the story-39 flags FixFinalizeIdem, FixSweepRound    *)
(* and FixSeedCount cite main fad175f (README section 11).                *)
(*                                                                         *)
(* ABSTRACTIONS (and why they are sound for the properties checked)        *)
(* A1 Time is abstract. A scheduler next-due stamp is "none" | "due" |     *)
(*    "wait"; waitQ orders waiting favorites by completion order (all      *)
(*    favorites share ONE interval in production: FavoriteRow has no       *)
(*    intervalMs field, so the per-favorite override in scheduler.ts:229   *)
(*    is dead code -> N/A). Tick = "time passes until the head(s) of waitQ *)
(*    are due"; if a wake timer is pending it fires and dispatches.        *)
(*    Jitter ([I,I+J), J << I) can reorder two favorites whose completions *)
(*    are < J apart; ignored - it cannot starve anybody (each due stamp is *)
(*    finite and fixed once set) and does not affect safety.               *)
(* A2 The wake timer is a boolean `timer`. scheduler.ts arm() dedupes on   *)
(*    armedAt and never cancels timers; we argued (README §Timer) that no  *)
(*    wake is ever lost, so "some timer pending" is the faithful abstraction*)
(* A3 JS atomicity: everything between two awaits is one TLA step. Where   *)
(*    the code runs a synchronous multi-statement block (sqlite writes) we *)
(*    split it into steps guarded by `lockK` so that NOTHING but a HARD    *)
(*    crash (kill -9 / OOM / power) can interleave; SIGTERM cannot         *)
(*    interrupt synchronous code (it is an event-loop callback).           *)
(*    Dispatch is likewise a locked continuation of whatever triggered it. *)
(* A4 Network/engine failures (timeout, reset, DNS, 403/404/429/5xx,       *)
(*    anti-bot challenge, unparseable/truncated body, per-event deadline   *)
(*    expiry) all surface as getInfo REJECTING (engine.ts:132); they take  *)
(*    one code path -> one nondeterministic action NetFail (budget B_Net). *)
(*    A truncated-but-parseable body / malformed listing is a SUCCESS with *)
(*    a proper subset of the real chapter list (budget B_Partial).         *)
(*    Hangs are bounded by the engine per-event wall-clock deadline        *)
(*    (engine/events/deadline.ts) and transport timeouts -> modelled as    *)
(*    "arbitrarily slow, eventually fails" = fair Fetch.                   *)
(* A5 One host for all favorites (worst case for pacing). The pacer is the *)
(*    token bucket with capacity Cap; Refill = "one pacing interval of     *)
(*    time elapsed". `granted` counts grants since the last refill, so     *)
(*    granted <= 1 <=> no two paced requests closer than the interval.     *)
(*    Before bootstrap moduleRows is empty, rootUrlOf() is undefined and   *)
(*    acquire() returns immediately (host-pacing.ts:126) - but then        *)
(*    getInfo throws 503 / createHooks throws "unknown module" BEFORE any  *)
(*    network I/O, so pre-boot is unpaced but also traffic-free.           *)
(* A6 Chapter labels: site[f][c] in -1 (absent) | 0..B_Rename (label      *)
(*    version). The stored downloaded list stores <<link,label>> pairs so  *)
(*    the MutDiffByLabel mutant can key on labels; the faithful diff keys  *)
(*    on the link only (diff.ts:39 hasChapter). Case-folding is identity   *)
(*    here (links are already canonical in the model).                     *)
(* A7 Download lane: one lane, LaneSlots slots, jobs never cancelled while *)
(*    running (the DownloadLane model covers cancel/pause races); retry    *)
(*    backoff elapses nondeterministically. Image-level failures -> retry  *)
(*    (attempts budget MaxAttempts) ; storage failures (ENOSPC, EACCES,    *)
(*    rename/EXDEV, vanished work dir) and anti-bot/404 -> failed.         *)
(* A8 Counters are bounded by budgets; violations stop TLC first.         *)
(* NOT modelled: catalogs/browse, transferPreview (read-only), FMD2 file   *)
(* import (seeded offline, no detection), webhook HTTP delivery (fire-and- *)
(* forget, own retry budget), the Lua engine. Transfer = Remove(old) +     *)
(* Add(new) for scheduling purposes (engine.ts:337-338).                   *)
(***************************************************************************)
EXTENDS Integers, FiniteSets, Sequences, TLC

CONSTANTS
  NFavs, NLinks,                 \* 1..2 favorites ("f1","f2"), 1..3 chapter links ("c1".."c3", publication order)
  MaxConc, LaneSlots, MaxAttempts,
  InitFavs,                      \* favorites present at first boot (never checked yet)
  InitSite,                      \* links already listed on every site at start
  AutoChoices, IntervalChoices, StartupChoices,
  \* finite failure / environment budgets
  B_Crash, B_Hard, B_Net, B_Partial, B_Site, B_Rename, B_User, B_Manual,
  B_Batch, B_Settings, B_Inbox, B_Purge, B_JobOps, B_Dl,
  AllowMissing,                  \* manual missing-chapter check (report only)
  AssumeRestartSlow,             \* a restart (process boot + D20 bootstrap) takes >= one pacing interval
  AssumeSweepFits,               \* a full check sweep is shorter than the check interval (liveness of L_Digest)
  \* FIX flags (proposed code changes; FALSE = faithful code)
  FixStartAfterBoot, FixPoke, FixSingleFlight, FixFreshRow, FixAnnounce,
  FixLaneBootGate, FixFinalizeIdem, FixReAddSeed, FixAtomicEnqueue,
  FixLiveJobGuard, FixUpgradeSeed,
  FixSweepRound, FixSeedCount,   \* story 39 (PR #20): F13 sweep-end rule, F17 seed bar
  FixSeedSet,                    \* story 48: F18 seed by chapter identity (refines FixSeedCount)
  SeedStreak,                    \* story 48: seed checks after which a marker below the bar clears (rev. 3)
  AssumeAppendOrder,             \* story 48: chapters are published in c1, c2, c3 order
  ListNewestFirst,               \* story 48: the site LISTS newest-first (only the position mutant reads it)
  InitUpgraded,                  \* the InitFavs rows come from a pre-0.5 data dir (empty list, marked)
  \* MUTATION flags (remove a guard the code relies on; TLC must find a violation)
  MutPacerCap2, MutNoSlotCap, MutDiffByLabel, MutInboxNoIgnore, MutNoDualWrite,
  MutSeedAgreeOnly,              \* story 48 head 87d4c73: every unknown link is seeded (review B1)
  MutSeedByPosition              \* story 48 head 2b43745: the position rule (review B1')

FavSeq  == SubSeq(<<"f1", "f2">>, 1, NFavs)   \* rowid order
LinkSeq == SubSeq(<<"c1", "c2", "c3">>, 1, NLinks)  \* publication order
Favs   == {FavSeq[i] : i \in 1..Len(FavSeq)}
Links  == {LinkSeq[i] : i \in 1..Len(LinkSeq)}
Labels == 0..B_Rename
Procs  == {<<"S", f>> : f \in Favs} \cup {<<"M", f>> : f \in Favs} \cup {<<"B", "b">>}
BProc  == <<"B", "b">>
Cap    == IF MutPacerCap2 THEN 2 ELSE 1
Min(a, b) == IF a < b THEN a ELSE b
Max(a, b) == IF a > b THEN a ELSE b
Pos(c) == CHOOSE i \in 1..Len(LinkSeq) : LinkSeq[i] = c
\* the position in the site's LISTING (oldest-first or newest-first)
Idx(c) == IF ListNewestFirst THEN Len(LinkSeq) + 1 - Pos(c) ELSE Pos(c)
SeqRemove(s, x) == SelectSeq(s, LAMBDA y : y # x)
Range(s) == {s[i] : i \in DOMAIN s}

\* sp = known_seed_pending (the story-34 upgrade marker, a favorite column);
\* sl = ghost: the links that the upgrade seed marked known;
\* cc = current_chapter (the stored listing length). It is only read while sp
\* holds (FixSeedCount, F17), so it is tracked only then and is 0 otherwise.
\* ss = the seed-check count of a pending seed (story 48, FixSeedSet;
\* column known_seed_checks). 0 unless sp holds.
\* lt = ghost: links the site published AFTER the favorite's first seed (story
\* 48 review B1: none of them may ever be seeded, NoLateAbsorb).
NoRow == [ex |-> FALSE, en |-> FALSE, au |-> FALSE, li |-> {}, sp |-> FALSE, sl |-> {}, cc |-> 0, ss |-> 0, lt |-> {}]
Idle  == [pc |-> "idle", f |-> FavSeq[1], kind |-> "check", snap |-> NoRow, add |-> {}]

VARIABLES
  \* ---- persisted (app.db) ----
  fav,        \* favorite row: [ex, en, au, li]  (li = downloadedChapterList as <<link,label>>)
  site,       \* the upstream site listing (environment)
  inbox,      \* inbox_event per (fav, link): "none" | "unseen" | "seen"
  inboxN,     \* ghost: how many times an UNSEEN row was created for (fav, link)
  announced,  \* FixAnnounce only: persisted set of links already fed to the inbox
  jobs,       \* job table (download lane): Seq of [f, c, st, ph, att]
  ledger,     \* downloaded_chapters (global ledger) per favorite url
  finN,       \* ghost: finalized artifacts per (fav, link)  (download count)
  engN,       \* ghost: download jobs created BY THE ENGINE per (fav, link)
  intervalOn, \* settings favorites.scheduler intervalMinutes > 0
  startup,    \* settings favorites.scheduler checkAtStartup
  deleted, userEn, userAu,   \* ghosts: the user's last intent per favorite
  \* ---- in-memory (lost on crash) ----
  up, booted, stopped, nd, waitQ, running, timer,
  chk, bOn, bq, bCancel,
  token, granted, pq,
  lockK, lockP,
  tally,      \* SweepAccumulator holds an un-emitted tally
  swept,      \* FixSweepRound: scheduler.ts sweepChecked (favorites checked this sweep)
  \* ---- ghosts ----
  okBit,      \* flips on every SUCCESSFUL scheduled check of f
  lastFailed, \* last scheduled check of f failed
  wasted,     \* a scheduled check failed with 503 'registry not ready'
  preBootJobFail, \* a download job failed terminally because the registry was not booted
  bud         \* remaining environment budgets

pv   == <<fav, site, inbox, inboxN, announced, jobs, ledger, finN, engN,
          intervalOn, startup, deleted, userEn, userAu>>
sv   == <<stopped, nd, waitQ, running, timer, tally, swept, okBit, lastFailed, wasted>>
cv   == <<chk, bOn, bq, bCancel>>
pacv == <<token, granted, pq>>
mv   == <<up, booted, lockK, lockP, preBootJobFail, bud>>
vars == <<pv, sv, cv, pacv, mv>>

Free   == lockK = "free"
Live(f) == fav[f].ex /\ fav[f].en            \* assembly.ts:1065 list() filter
SiteList(f) == {<<c, site[f][c]>> : c \in {c2 \in Links : site[f][c2] >= 0}}
\* FixReAddSeed (as shipped, story 02): the diff also skips every link in the
\* favorite's downloaded_chapters ledger row (diff.ts newChapters, 4th arg),
\* read AFTER the fetch (engine.ts runCheck).
Known(f, li, c, l) == \/ IF MutDiffByLabel THEN <<c, l>> \in li
                         ELSE \E q \in li : q[1] = c          \* diff.ts link membership
                      \/ FixReAddSeed /\ c \in ledger[f]
\* a checkFavorite that really fetches (joined checks wait for it). Only
\* checkFavorite is single-flighted (engine.ts checksInFlight); checkMissing
\* is not, so a missing check neither joins nor is joined.
InFlight(f) == \E p \in Procs : chk[p].pc \notin {"idle", "join"} /\ chk[p].f = f
                                /\ chk[p].kind = "check"
\* FixSingleFlight = engine-level per-favorite promise join: a check of a
\* favorite that already has a fetching check awaits that check's result.
StartPc(f, kind) == IF FixSingleFlight /\ kind = "check" /\ InFlight(f) THEN "join" ELSE "acq"
\* FixLiveJobGuard (as shipped, story 12 + RuntimeJobService.createDownload):
\* a download enqueue for a chapter that already has a live job (queued,
\* running, retry; a held row is still queued) replays that job
\* (queue.ts enqueueTx), and a FINISHED chapter (library file on record /
\* newest job done) is not enqueued again without an explicit redownload
\* (download-lane.ts isFinished). Either way no row is inserted.
LiveJobFor(f, c) == \E k \in 1..Len(jobs) : jobs[k].f = f /\ jobs[k].c = c
                                            /\ jobs[k].st \in {"queued", "running", "retry", "paused"}
Finished(f, c) == finN[f][c] > 0
\* FixFinalizeIdem ghosts per job row: cl = claims so far (queue.ts stmtClaim
\* attempts + 1, capped at 2; recoverOrphans keeps it), n0 = finalized
\* artifacts of the chapter when the row was created (job.createdAt). Both
\* stay 0 without the flag, so the pre-39 state spaces are unchanged.
N0(f, c) == IF FixFinalizeIdem THEN finN[f][c] ELSE 0
Admit(f, c) == ~FixLiveJobGuard \/ (~LiveJobFor(f, c) /\ ~Finished(f, c))
RunningJobs == {k \in 1..Len(jobs) : jobs[k].st = "running"}
Dec(field) == bud' = [bud EXCEPT ![field] = @ - 1]

Init ==
  /\ \E a \in [Favs -> AutoChoices] :
        /\ fav = [f \in Favs |-> IF f \in InitFavs
                                 THEN [ex |-> TRUE, en |-> TRUE, au |-> a[f], li |-> {},
                                       sp |-> FixUpgradeSeed /\ InitUpgraded, sl |-> {},
                                       \* the 0.4.x check stored the listing it saw
                                       cc |-> IF FixSeedCount /\ FixUpgradeSeed /\ InitUpgraded
                                              THEN Cardinality(InitSite) ELSE 0,
                                       ss |-> 0, lt |-> {}]
                                 ELSE NoRow]
        /\ userAu = [f \in Favs |-> a[f]]
  /\ site = [f \in Favs |-> [c \in Links |-> IF c \in InitSite THEN 0 ELSE -1]]
  /\ inbox = [f \in Favs |-> [c \in Links |-> "none"]]
  /\ inboxN = [f \in Favs |-> [c \in Links |-> 0]]
  /\ announced = [f \in Favs |-> {}]
  /\ jobs = <<>>
  /\ ledger = [f \in Favs |-> {}]
  /\ finN = [f \in Favs |-> [c \in Links |-> 0]]
  /\ engN = [f \in Favs |-> [c \in Links |-> 0]]
  /\ intervalOn \in IntervalChoices
  /\ startup \in StartupChoices
  /\ deleted = [f \in Favs |-> FALSE]
  /\ userEn = [f \in Favs |-> TRUE]
  /\ up = FALSE /\ booted = FALSE /\ stopped = TRUE
  /\ nd = [f \in Favs |-> "none"] /\ waitQ = <<>> /\ running = {} /\ timer = FALSE
  /\ chk = [p \in Procs |-> Idle] /\ bOn = FALSE /\ bq = <<>> /\ bCancel = FALSE
  /\ token = Cap /\ granted = 0 /\ pq = <<>>
  /\ lockK = "free" /\ lockP = BProc
  /\ tally = FALSE /\ swept = {}
  /\ okBit = [f \in Favs |-> FALSE] /\ lastFailed = [f \in Favs |-> FALSE]
  /\ wasted = FALSE /\ preBootJobFail = FALSE
  /\ bud = [crash |-> B_Crash, hard |-> B_Hard, net |-> B_Net, partial |-> B_Partial,
            site |-> B_Site, rename |-> B_Rename, user |-> B_User, manual |-> B_Manual,
            batch |-> B_Batch, settings |-> B_Settings, inbox |-> B_Inbox,
            purge |-> B_Purge, jobops |-> B_JobOps, dl |-> B_Dl]

-----------------------------------------------------------------------------
(* ======================= scheduler (scheduler.ts) ======================= *)

\* start() scheduler.ts:123-135 : every listed favorite with interval>0 and
\* no stamp is due NOW, then dispatch().
StartSched ==
  /\ stopped' = FALSE
  /\ nd' = [f \in Favs |-> IF Live(f) /\ intervalOn /\ nd[f] = "none" THEN "due" ELSE nd[f]]
  /\ lockK' = "dispatch"

\* dispatch() scheduler.ts:187-208 = rescan :256-268 + claim :271-313 + arm :322-347.
\* claim() runs deps.check() synchronously up to the first await, i.e.
\* engine.ts:120 getFavorite (the SNAPSHOT) happens inside the dispatch step.
Dispatch ==
  /\ lockK = "dispatch"
  /\ lockK' = "free"
  /\ IF stopped
     THEN UNCHANGED <<nd, waitQ, running, chk, timer>>          \* :188 stopped -> return
     ELSE LET nd1 == [f \in Favs |->
                       IF ~Live(f) /\ f \notin running THEN "none"           \* rescan: drop
                       ELSE IF Live(f) /\ nd[f] = "none" /\ intervalOn
                               /\ ~(FixPoke /\ f \in running)
                       \* 0.4.4: a new key is due NOW. Shipped (story 03): a key
                       \* first seen by the rescan is due one interval (+jitter)
                       \* out, the FMD2 next timer tick (scheduler.ts rescan).
                       THEN IF FixPoke THEN "wait" ELSE "due"
                       ELSE nd[f]]
              newW == SelectSeq(FavSeq, LAMBDA g : nd[g] = "none" /\ nd1[g] = "wait")
              claimable == {f \in Favs : nd1[f] = "due" /\ f \notin running /\ Live(f)}
              free == IF MutNoSlotCap THEN Cardinality(claimable)
                      ELSE MaxConc - Cardinality(running)            \* :199
              k == Min(free, Cardinality(claimable))
          IN \E C \in SUBSET claimable :
               /\ Cardinality(C) = k
               /\ nd' = nd1
               /\ waitQ' = SelectSeq(waitQ, LAMBDA g : nd1[g] = "wait") \o newW
               /\ running' = running \cup C                          \* :277
               /\ chk' = [p \in Procs |->
                            IF p[1] = "S" /\ p[2] \in C
                            THEN [pc |-> StartPc(p[2], "check"), f |-> p[2], kind |-> "check",
                                  snap |-> fav[p[2]], add |-> {}]
                            ELSE chk[p]]
               \* arm() :322-347 - a timer is armed only when the earliest idle
               \* stamp is in the future (no idle favorite already due).
               /\ timer' = (timer \/
                            ((\E g \in Favs : g \notin running' /\ nd1[g] = "wait")
                             /\ ~(\E g \in Favs : g \notin running' /\ nd1[g] = "due")))
  /\ UNCHANGED <<pv, stopped, tally, swept, okBit, lastFailed, wasted, bOn, bq, bCancel,
                 pacv, up, booted, lockP, preBootJobFail, bud>>

\* Time passes: the oldest waiting stamps become due; a pending wake timer
\* fires (arm() :341-346: armedAt=undefined; if !stopped dispatch()).
\* AssumeSweepFits: no interval elapses while a scheduled check runs, i.e. a
\* sweep (favorites / MaxConc slots x per-check time) is shorter than the
\* interval. Without it a stamp can expire during every check and the
\* scheduler is never idle (README F13).
Tick ==
  /\ up /\ Free
  /\ waitQ # <<>> \/ timer
  /\ AssumeSweepFits => running = {}
  /\ \E n \in (IF waitQ = <<>> THEN {0} ELSE 1..Len(waitQ)) :
       LET pre == Range(SubSeq(waitQ, 1, n)) IN
       /\ nd' = [f \in Favs |-> IF f \in pre THEN "due" ELSE nd[f]]
       /\ waitQ' = SubSeq(waitQ, n + 1, Len(waitQ))
  /\ IF timer /\ ~stopped
     THEN timer' = FALSE /\ lockK' = "dispatch"
     ELSE UNCHANGED <<timer, lockK>>
  /\ UNCHANGED <<pv, stopped, running, tally, swept, okBit, lastFailed, wasted, cv, pacv,
                 up, booted, lockP, preBootJobFail, bud>>

\* Completion continuation of a scheduled check, scheduler.ts:280-311:
\* onError (fail) / recordCheck (ok) ; running.delete ; nextDue := now+I+J or
\* delete when interval<=0 ; sweep boundary -> onSweepIdle -> digest ; dispatch.
\* FixSweepRound (story 39, F13; scheduler.ts:338-368 at fad175f): the key
\* joins sweepChecked, and the sweep also ends when a favorite already in
\* sweepChecked is due again (sweepWrapped :282-291). A running favorite keeps
\* its due stamp in the code (claim() does not touch nextDue) and in the
\* model (nd stays "due"), so a re-claimed one counts as due again in both.
SFin(f, ok, pre) ==
  LET nd2 == [nd EXCEPT ![f] = IF intervalOn THEN "wait" ELSE "none"]
      r2  == running \ {f}
      sw1 == IF FixSweepRound THEN swept \cup {f} ELSE {}
      idle == r2 = {} /\ \A g \in Favs : nd2[g] # "due"
      wrapped == \E g \in sw1 : nd2[g] = "due"
      emit == idle \/ wrapped
  IN /\ running' = r2
     /\ nd' = nd2
     /\ waitQ' = IF intervalOn THEN Append(SeqRemove(waitQ, f), f) ELSE SeqRemove(waitQ, f)
     /\ tally' = ~emit                                   \* :360-368 + sweep.ts take()
     /\ swept' = IF emit THEN {} ELSE sw1                \* :367 sweepChecked.clear()
     /\ okBit' = IF ok THEN [okBit EXCEPT ![f] = ~@] ELSE okBit
     /\ lastFailed' = [lastFailed EXCEPT ![f] = ~ok]
     /\ wasted' = (wasted \/ pre)
     /\ lockK' = "dispatch"                                       \* :310
     /\ UNCHANGED <<stopped, timer>>

Fin(p, ok, pre) ==
  /\ chk' = [chk EXCEPT ![p] = Idle]
  /\ lockP' = lockP
  /\ IF p[1] = "S" THEN SFin(p[2], ok, pre)
     ELSE /\ lockK' = "free"
          /\ UNCHANGED sv

\* setDefaultIntervalMs scheduler.ts:153-169 via PUT /api/settings/favorites
\* (assembly.ts:1106-1109). Persisted first, then applied live.
SetInterval(b) ==
  /\ up /\ Free /\ bud.settings > 0 /\ intervalOn # b
  /\ Dec("settings")
  /\ intervalOn' = b
  /\ IF ~b
     THEN /\ nd' = [f \in Favs |-> "none"] /\ waitQ' = <<>>    \* :155-157 clear, NO dispatch
          /\ UNCHANGED lockK
     ELSE IF FixStartAfterBoot /\ stopped
     \* shipped (story 03): before start() only the cadence changes;
     \* start() stamps every favorite itself (scheduler.ts setDefaultIntervalMs)
     THEN UNCHANGED <<nd, waitQ, lockK>>
     ELSE /\ nd' = [f \in Favs |-> IF Live(f) THEN "due" ELSE nd[f]]  \* :163-166
          /\ waitQ' = SelectSeq(waitQ, LAMBDA g : ~Live(g))
          /\ lockK' = "dispatch"                                \* :168
  /\ UNCHANGED <<fav, site, inbox, inboxN, announced, jobs, ledger, finN, engN,
                 startup, deleted, userEn, userAu, stopped, running, timer, tally, swept,
                 okBit, lastFailed, wasted, cv, pacv, up, booted, lockP, preBootJobFail>>

\* checkAtStartup is only persisted; the live sink (assembly.ts:1106-1109)
\* never calls start(): it takes effect at the next restart.
SetStartup(b) ==
  /\ up /\ Free /\ bud.settings > 0 /\ startup # b
  /\ Dec("settings")
  /\ startup' = b
  /\ UNCHANGED <<fav, site, inbox, inboxN, announced, jobs, ledger, finN, engN,
                 intervalOn, deleted, userEn, userAu, sv, cv, pacv, up, booted,
                 lockK, lockP, preBootJobFail>>

-----------------------------------------------------------------------------
(* ===================== process lifecycle (assembly) ===================== *)

\* buildRuntime (assembly.ts:428..1113): lane starts (:965), scheduler.start()
\* ONLY when checkAtStartup (:1111-1113) and BEFORE bootstrap (runtime-entry
\* :120 runs bootstrap after listen). FixStartAfterBoot defers start to Boot.
Restart ==
  /\ ~up /\ Free
  /\ up' = TRUE
  /\ IF startup /\ ~FixStartAfterBoot
     THEN StartSched
     ELSE UNCHANGED <<stopped, nd, lockK>>
  /\ UNCHANGED <<pv, waitQ, running, timer, tally, swept, okBit, lastFailed, wasted, cv, pacv,
                 booted, lockP, preBootJobFail, bud>>

\* D20 bootstrap finishes: bootRegistry() sets booted=true (assembly.ts:521).
\* FIXED variant: the scheduler always starts here; checkAtStartup only
\* selects "first sweep now" vs "first sweep after one interval".
Boot ==
  /\ up /\ ~booted /\ Free
  /\ booted' = TRUE
  /\ IF FixStartAfterBoot
     THEN /\ stopped' = FALSE
          /\ IF startup
             THEN /\ nd' = [f \in Favs |-> IF Live(f) /\ intervalOn THEN "due" ELSE nd[f]]
                  /\ waitQ' = waitQ /\ timer' = timer
                  /\ lockK' = "dispatch"
             ELSE LET W == SelectSeq(FavSeq, LAMBDA f : Live(f) /\ intervalOn) IN
                  /\ nd' = [f \in Favs |-> IF f \in Range(W) THEN "wait" ELSE nd[f]]
                  /\ waitQ' = W
                  /\ timer' = (W # <<>>)
                  /\ UNCHANGED lockK
     ELSE UNCHANGED <<stopped, nd, waitQ, timer, lockK>>
  /\ UNCHANGED <<pv, running, tally, swept, okBit, lastFailed, wasted, cv, pacv,
                 up, lockP, preBootJobFail, bud>>

CrashReset ==
  /\ up' = FALSE /\ booted' = FALSE /\ stopped' = TRUE
  /\ nd' = [f \in Favs |-> "none"] /\ waitQ' = <<>> /\ running' = {} /\ timer' = FALSE
  /\ chk' = [p \in Procs |-> Idle] /\ bOn' = FALSE /\ bq' = <<>> /\ bCancel' = FALSE
  /\ token' = Cap /\ pq' = <<>>
  /\ granted' = IF AssumeRestartSlow THEN 0 ELSE granted
  /\ lockK' = "free" /\ lockP' = BProc
  /\ tally' = FALSE                                   \* digest tally is lossy (assembly.ts:1322)
  /\ swept' = {}
  \* queue.ts:378 recoverOrphans on open: running -> retry
  /\ jobs' = [k \in 1..Len(jobs) |->
                IF jobs[k].st = "running" THEN [jobs[k] EXCEPT !.st = "retry", !.ph = "none"]
                ELSE jobs[k]]
  /\ UNCHANGED <<fav, site, inbox, inboxN, announced, ledger, finN, engN, intervalOn,
                 startup, deleted, userEn, userAu, okBit, lastFailed, wasted, preBootJobFail>>

\* SIGTERM / container stop / crash at an ASYNC boundary (drain + 25 s forced
\* exit, runtime-entry.ts:54-97, is a crash at some async boundary).
Crash ==
  /\ up /\ Free /\ bud.crash > 0
  /\ CrashReset
  /\ Dec("crash")

\* kill -9 / OOM / power loss INSIDE a synchronous sqlite block.
HardCrash ==
  /\ up /\ ~Free /\ bud.hard > 0
  /\ CrashReset
  /\ Dec("hard")

-----------------------------------------------------------------------------
(* ================== the check engine (engine.ts:119-203) ================= *)

NewChk(f, kind) == [pc |-> StartPc(f, kind), f |-> f, kind |-> kind, snap |-> fav[f], add |-> {}]

\* engine.ts:129-131 await pacer.acquire(moduleId)  (host-pacing.ts:124-134).
\* Pre-boot rootUrlOf() is undefined -> acquire resolves at once and getInfo
\* throws 503 in the very next microtask: nothing (in particular not the
\* multi-second bootstrap) can interleave, so the 503 is folded in here.
Acq(p) ==
  /\ up /\ Free /\ chk[p].pc = "acq"
  /\ IF booted
     THEN /\ pq' = Append(pq, [k |-> "chk", p |-> p, j |-> 0])
          /\ chk' = [chk EXCEPT ![p].pc = "pace"]
          /\ UNCHANGED <<pv, sv, bOn, bq, bCancel, token, granted, mv>>
     ELSE /\ Fin(p, FALSE, p[1] = "S")                  \* assembly.ts:612-619 503
          /\ UNCHANGED <<pv, bOn, bq, bCancel, pacv, up, booted, preBootJobFail, bud>>

\* host-pacing.ts:153-163 take()/:180-197 pump(): FIFO, one token per grant.
Grant ==
  /\ up /\ Free /\ pq # <<>> /\ token >= 1
  /\ LET h == Head(pq) IN
     /\ IF h.k = "chk"
        THEN /\ chk' = [chk EXCEPT ![h.p].pc = "fetch"] /\ UNCHANGED jobs
        ELSE /\ jobs' = [jobs EXCEPT ![h.j].ph = "run"] /\ UNCHANGED chk
  /\ pq' = Tail(pq)
  /\ token' = token - 1
  /\ granted' = granted + 1
  /\ UNCHANGED <<fav, site, inbox, inboxN, announced, ledger, finN, engN, intervalOn,
                 startup, deleted, userEn, userAu, sv, bOn, bq, bCancel, mv>>

\* one pacing interval elapses (continuous refill :166-172)
Refill ==
  /\ up /\ Free /\ token < Cap
  /\ token' = token + 1 /\ granted' = 0
  /\ UNCHANGED <<pv, sv, cv, pq, mv>>

\* engine.ts:132-203 after getInfo resolves: the rest of checkFavorite is
\* synchronous (better-sqlite3). Step 1 = upsertFavorite(updated) :145-155
\* + inbox record :168-174 ; then (autoDownload && new) createDownload loop
\* :180-197 (step C2) and dualWriteNewChapters :264-277 (step C3).
\* The normal check of a fetched listing against a base row (the ELSE branch
\* of Commit1; story 48 also runs it for the new chapters of a pending seed).
Diff(p, base, live) ==
  LET f    == chk[p].f
      newP == {q \in live : ~Known(f, base.li, q[1], q[2])}
      newL == {q[1] : q \in newP}
      rec  == newL \ (IF FixAnnounce THEN announced[f] ELSE {})
  IN
  /\ fav' = [fav EXCEPT ![f] = [base EXCEPT !.ex = TRUE]]     \* FULL-ROW upsert (store.ts:391)
  /\ inbox' = [inbox EXCEPT ![f] = [c \in Links |->
                  IF c \in rec /\ inbox[f][c] = "none" THEN "unseen" ELSE inbox[f][c]]]
  /\ inboxN' = [inboxN EXCEPT ![f] = [c \in Links |->
                  IF c \in rec /\ (inbox[f][c] = "none" \/ MutInboxNoIgnore)
                  THEN Min(inboxN[f][c] + 1, 3) ELSE inboxN[f][c]]]
  /\ announced' = IF FixAnnounce THEN [announced EXCEPT ![f] = @ \cup newL] ELSE announced
  /\ IF base.au /\ newL # {}                                 \* :180 favorite.autoDownload (SNAPSHOT)
     THEN /\ chk' = [chk EXCEPT ![p].pc = "c2", ![p].add = newP]
          /\ lockK' = "proc" /\ lockP' = p
          /\ UNCHANGED sv
     ELSE Fin(p, TRUE, FALSE)
  /\ UNCHANGED <<site, jobs, ledger, finN, engN, intervalOn, startup, deleted, userEn, userAu,
                 bOn, bq, bCancel, pacv, up, booted, preBootJobFail>>

Commit1(p, live) ==
  LET f    == chk[p].f
      s    == chk[p].snap
      cur  == fav[f]
      base == IF FixFreshRow THEN cur ELSE s
      newP == {q \in live : ~Known(f, base.li, q[1], q[2])}
      newL == {q[1] : q \in newP}
      rec  == newL \ (IF FixAnnounce THEN announced[f] ELSE {})
  IN
  IF FixFreshRow /\ ~cur.ex
  THEN /\ Fin(p, TRUE, FALSE)                         \* fix: vanished row -> skip
       /\ UNCHANGED <<pv, bOn, bq, bCancel, pacv, up, booted, preBootJobFail>>
  \* FixUpgradeSeed (story 34, engine.ts:189-221): a favorite still marked
  \* known_seed_pending is SEEDED by its next successful check, not diffed: the
  \* fetched list is merged into the known list and the marker cleared; no
  \* inbox row, no download. An empty fetched list keeps the marker. Only
  \* checkFavorite does this (checkMissing ignores the marker).
  \* FixSeedCount (story 39, F17; engine.ts:209-233 at fad175f): the marker
  \* also stays while the fetched list is SHORTER than current_chapter (the
  \* stored count); a non-empty list is merged and writes its own count, so
  \* the bar is "not shorter than the last listing".
  \* FixSeedSet (story 48, rev. 3 after review B1'; engine.ts seedPending):
  \* order-independent, like FMD2's new-chapter test (a set difference,
  \* uFavoritesManager.pas:352-366). Every non-empty listing is merged into
  \* the seed; the marker clears once the merged seed holds the bar cc, or
  \* after SeedStreak (KNOWN_SEED_MAX_CHECKS) seed checks. cc is not written
  \* while pending (nor by a missing check).
  ELSE IF FixUpgradeSeed /\ FixSeedCount /\ FixSeedSet /\ ~MutSeedByPosition
          /\ chk[p].kind = "check" /\ cur.sp
  THEN LET liveL    == {q[1] : q \in live}
           knownL   == {q[1] : q \in cur.li}
           complete == Cardinality(knownL \cup liveL) >= cur.cc \/ cur.ss + 1 >= SeedStreak
       IN /\ fav' = IF live = {} THEN fav
                    ELSE [fav EXCEPT ![f] = [cur EXCEPT !.li = cur.li \cup live,
                                                        !.sl = cur.sl \cup liveL,
                                                        !.sp = ~complete,
                                                        !.cc = IF complete THEN 0 ELSE cur.cc,
                                                        !.ss = IF complete THEN 0 ELSE cur.ss + 1]]
          /\ Fin(p, TRUE, FALSE)
          /\ UNCHANGED <<site, inbox, inboxN, announced, jobs, ledger, finN, engN, intervalOn,
                         startup, deleted, userEn, userAu, bOn, bq, bCancel, pacv, up, booted,
                         preBootJobFail>>
  \* MUTANTS of earlier revisions: MutSeedByPosition = rev. 2 (2b43745, position
  \* rule), + MutSeedAgreeOnly = rev. 1 (87d4c73, agreeing listings only).
  ELSE IF FixUpgradeSeed /\ FixSeedCount /\ FixSeedSet /\ chk[p].kind = "check" /\ cur.sp
  THEN \* rev. 2: seed by
       \* chapter POSITION. A link before the last known one is an old chapter a
       \* truncated listing dropped (seeded); a link after it is NEW (normal diff)
       \* unless it fills a seed still short of the bar cc (a tail-truncated first
       \* listing). The marker clears on a quiet listing (seeds nothing) while
       \* the seed holds the bar, or after SeedStreak quiet listings in a row.
       LET liveL   == {q[1] : q \in live}
           knownL  == {q[1] : q \in cur.li}
           anchors == liveL \cap knownL
           lastK   == IF anchors = {} THEN 0
                      ELSE CHOOSE i \in {Idx(c) : c \in anchors} : \A c \in anchors : Idx(c) <= i
           unknown == liveL \ knownL
           \* a listing that shares no link with a non-empty seed cannot be placed:
           \* it changes nothing, until SeedStreak of them in a row re-seed
           unplaced == lastK = 0 /\ knownL # {} /\ ~MutSeedAgreeOnly
           reseed  == unplaced /\ cur.ss + 1 >= SeedStreak
           gap     == IF unplaced /\ ~reseed THEN {}
                      ELSE {c \in unknown : lastK = 0 \/ Idx(c) < lastK \/ MutSeedAgreeOnly}
           tail    == unknown \ gap
           short   == cur.cc - Cardinality(knownL \cup gap)
           fillS   == IF unplaced THEN {}
                      ELSE {c \in tail : Cardinality({d \in tail : Idx(d) <= Idx(c)}) <= short}
           absorbed == gap \cup fillS
           newT    == IF unplaced THEN {} ELSE tail \ fillS
           quiet   == lastK # 0 /\ absorbed = {}
           streak  == IF quiet \/ (unplaced /\ ~reseed) THEN Min(cur.ss + 1, SeedStreak) ELSE 0
           complete == quiet /\ ~unplaced /\ (Cardinality(knownL \cup absorbed) >= cur.cc \/ streak >= SeedStreak)
           row == [cur EXCEPT !.li = cur.li \cup {q \in live : q[1] \in absorbed},
                              !.sl = cur.sl \cup absorbed,
                              !.sp = ~complete,
                              !.cc = IF complete THEN 0
                                     ELSE IF lastK = 0 THEN Max(cur.cc, Cardinality(liveL))
                                     ELSE cur.cc,
                              !.ss = IF complete THEN 0 ELSE streak]
       IN IF live = {}
          THEN /\ Fin(p, TRUE, FALSE)
               /\ UNCHANGED <<fav, site, inbox, inboxN, announced, jobs, ledger, finN, engN, intervalOn,
                              startup, deleted, userEn, userAu, bOn, bq, bCancel, pacv, up, booted,
                              preBootJobFail>>
          ELSE IF newT = {}
          THEN /\ fav' = [fav EXCEPT ![f] = row]
               /\ Fin(p, TRUE, FALSE)
               /\ UNCHANGED <<site, inbox, inboxN, announced, jobs, ledger, finN, engN, intervalOn,
                              startup, deleted, userEn, userAu, bOn, bq, bCancel, pacv, up, booted,
                              preBootJobFail>>
          ELSE Diff(p, row, live)
  ELSE IF FixUpgradeSeed /\ chk[p].kind = "check" /\ cur.sp
  THEN LET liveL   == {q[1] : q \in live}
           knownL  == {q[1] : q \in cur.li}
           complete == live # {} /\ (FixSeedCount => Cardinality(live) >= cur.cc) IN
       /\ fav' = IF live = {} THEN fav
                 ELSE [fav EXCEPT ![f] = [cur EXCEPT !.li = cur.li \cup live, !.sp = ~complete,
                                                     !.sl = cur.sl \cup liveL,
                                                     !.cc = IF complete THEN 0 ELSE Cardinality(live)]]
       /\ Fin(p, TRUE, FALSE)
       /\ UNCHANGED <<site, inbox, inboxN, announced, jobs, ledger, finN, engN, intervalOn,
                      startup, deleted, userEn, userAu, bOn, bq, bCancel, pacv, up, booted,
                      preBootJobFail>>
  ELSE IF chk[p].kind = "missing"
  THEN \* engine.ts:245-254 checkMissing: upsert of the snapshot row, report only.
       \* It writes current_chapter = the fetched length (engine.ts:387-394 at
       \* fad175f) even while the seed is pending, i.e. it moves the F17 bar.
       \* FixSeedSet (story 48): while the seed is pending it leaves the bar alone.
       /\ fav' = [fav EXCEPT ![f] = [base EXCEPT !.ex = TRUE,
                                     !.cc = IF FixSeedCount /\ ~FixSeedSet /\ base.sp
                                            THEN Cardinality(live) ELSE base.cc]]
       /\ Fin(p, TRUE, FALSE)
       /\ UNCHANGED <<site, inbox, inboxN, announced, jobs, ledger, finN, engN, intervalOn,
                      startup, deleted, userEn, userAu, bOn, bq, bCancel, pacv, up, booted,
                      preBootJobFail>>
  ELSE Diff(p, base, live)

Fetch(p) ==
  /\ up /\ Free /\ chk[p].pc = "fetch"
  /\ \/ /\ bud.net > 0                                  \* A4 network/anti-bot/5xx/429/...
        /\ Dec("net")
        /\ Fin(p, FALSE, FALSE)
        /\ UNCHANGED <<pv, bOn, bq, bCancel, pacv, up, booted, preBootJobFail>>
     \/ /\ booted
        /\ Commit1(p, SiteList(chk[p].f))
        /\ UNCHANGED bud
     \/ /\ booted /\ bud.partial > 0                     \* truncated/malformed listing
        /\ \E L \in SUBSET SiteList(chk[p].f) :
             /\ L # SiteList(chk[p].f)
             /\ Commit1(p, L)
        /\ Dec("partial")

NewJobs(f, P) ==
  LET ls == SelectSeq(LinkSeq, LAMBDA c : (\E q \in P : q[1] = c) /\ Admit(f, c)) IN
  [i \in 1..Len(ls) |-> [f |-> f, c |-> ls[i], st |-> "queued", ph |-> "none", att |-> 0,
                          cl |-> 0, n0 |-> N0(f, ls[i])]]

\* C3 = dualWriteNewChapters engine.ts:264-277: ledger merge, then
\* upsertFavorite({...updated(SNAPSHOT), list: stored ∪ new}).
DualWrite(p) ==
  LET f == chk[p].f
      base == IF FixFreshRow THEN fav[f] ELSE chk[p].snap
      P == chk[p].add
  IN
  /\ ledger' = IF MutNoDualWrite THEN ledger ELSE [ledger EXCEPT ![f] = @ \cup {q[1] : q \in P}]
  /\ fav' = IF MutNoDualWrite THEN fav
            ELSE [fav EXCEPT ![f] = [base EXCEPT !.ex = TRUE, !.li = fav[f].li \cup P]]

\* engine.ts:182-197 createDownload per new chapter (no idempotency key;
\* download-lane.ts:257-267 payload DROPS mangaKey/saveTo is never passed).
C2(p) ==
  /\ lockK = "proc" /\ lockP = p /\ chk[p].pc = "c2"
  /\ LET f == chk[p].f
         P == chk[p].add
         L == {c \in {q[1] : q \in P} : Admit(f, c)}     \* rows actually inserted
     IN /\ jobs' = jobs \o NewJobs(f, P)
        /\ engN' = [engN EXCEPT ![f] = [c \in Links |->
                      IF c \in L THEN Min(engN[f][c] + 1, 3) ELSE engN[f][c]]]
        /\ IF FixAtomicEnqueue
           THEN /\ DualWrite(p) /\ Fin(p, TRUE, FALSE)
           ELSE /\ chk' = [chk EXCEPT ![p].pc = "c3"]
                /\ UNCHANGED <<fav, ledger, sv, lockK, lockP>>
  /\ UNCHANGED <<site, inbox, inboxN, announced, finN, intervalOn, startup, deleted,
                 userEn, userAu, bOn, bq, bCancel, pacv, up, booted, preBootJobFail, bud>>

C3(p) ==
  /\ lockK = "proc" /\ lockP = p /\ chk[p].pc = "c3"
  /\ DualWrite(p)
  /\ Fin(p, TRUE, FALSE)
  /\ UNCHANGED <<site, inbox, inboxN, announced, jobs, finN, engN, intervalOn, startup,
                 deleted, userEn, userAu, bOn, bq, bCancel, pacv, up, booted,
                 preBootJobFail, bud>>

\* FixSingleFlight: the joined check resolves with the fetching check's result
JoinDone(p) ==
  /\ up /\ Free /\ chk[p].pc = "join" /\ ~InFlight(chk[p].f)
  /\ Fin(p, TRUE, FALSE)
  /\ UNCHANGED <<pv, bOn, bq, bCancel, pacv, up, booted, preBootJobFail, bud>>

-----------------------------------------------------------------------------
(* ============== manual + batch checks (favorites-service.ts) ============= *)

\* POST /api/favorites/:id/check  (:118-128) and /check-missing (:136-145)
CheckNow(f, kind) ==
  /\ up /\ Free /\ bud.manual > 0
  /\ kind = "missing" => AllowMissing
  /\ chk[<<"M", f>>].pc = "idle"
  /\ fav[f].ex                                   \* :119 404 otherwise
  /\ Dec("manual")
  /\ chk' = [chk EXCEPT ![<<"M", f>>] = NewChk(f, kind)]
  /\ UNCHANGED <<pv, sv, bOn, bq, bCancel, pacv, up, booted, lockK, lockP, preBootJobFail>>

\* checkBatch :147-199 (409 while one runs) ; rows = listFavorites() snapshot
BatchStart ==
  /\ up /\ Free /\ bud.batch > 0 /\ ~bOn
  /\ Dec("batch")
  /\ \E scope \in {"all", "enabled"} :
       bq' = SelectSeq(FavSeq, LAMBDA f : fav[f].ex /\ (scope = "all" \/ fav[f].en))
  /\ bOn' = TRUE /\ bCancel' = FALSE
  /\ UNCHANGED <<pv, sv, chk, pacv, up, booted, lockK, lockP, preBootJobFail>>

BatchCancel ==                                     \* cancelBatch :201-207
  /\ up /\ Free /\ bOn /\ ~bCancel
  /\ bCancel' = TRUE
  /\ UNCHANGED <<pv, sv, chk, bOn, bq, pacv, mv>>

BatchNext ==                                       \* loop body :168-193
  /\ up /\ Free /\ bOn /\ chk[BProc].pc = "idle"
  /\ IF bCancel \/ bq = <<>>
     THEN /\ bOn' = FALSE /\ bCancel' = FALSE /\ UNCHANGED <<bq, chk>>
     ELSE LET f == Head(bq) IN
          /\ bq' = Tail(bq)
          /\ IF fav[f].ex
             THEN chk' = [chk EXCEPT ![BProc] = NewChk(f, "check")]
             ELSE UNCHANGED chk                    \* 404 -> counted failed
          /\ UNCHANGED <<bOn, bCancel>>
  /\ UNCHANGED <<pv, sv, pacv, mv>>

-----------------------------------------------------------------------------
(* ===================== user favorite CRUD + inbox ======================= *)

UserPre == up /\ Free /\ bud.user > 0
PokeIfFix == IF FixPoke THEN lockK' = "dispatch" ELSE UNCHANGED lockK

\* 0.4.4 createFavorite: the downloaded list starts EMPTY.
\* Shipped (story 02, engine.ts addFavorite): a live fetch first, then the row
\* is inserted with the CURRENT live chapter list as known (FMD2 Add parity);
\* a failed fetch creates no row, and before boot getInfo is 503, so an add
\* needs the registry. The add's fetch is paced in the code; the model folds
\* fetch + insert into one step and does not count it in PacedSpacing.
Add(f, au) ==
  /\ UserPre /\ ~fav[f].ex
  /\ FixReAddSeed => booted
  /\ Dec("user")
  /\ fav' = [fav EXCEPT ![f] = [ex |-> TRUE, en |-> TRUE, au |-> au, sp |-> FALSE, sl |-> {}, cc |-> 0, ss |-> 0, lt |-> {},
                                li |-> IF FixReAddSeed THEN SiteList(f) ELSE {}]]
  /\ deleted' = [deleted EXCEPT ![f] = FALSE]
  /\ userEn' = [userEn EXCEPT ![f] = TRUE]
  /\ userAu' = [userAu EXCEPT ![f] = au]
  /\ PokeIfFix
  /\ UNCHANGED <<site, inbox, inboxN, announced, jobs, ledger, finN, engN, intervalOn,
                 startup, sv, cv, pacv, up, booted, lockP, preBootJobFail>>

\* service remove: deleteFavorite (inbox rows, ledger and jobs survive).
\* Shipped: the announced list is a column of the favorite row
\* (favorite.announced_chapter_list), so it goes with the row; every
\* favorites write path pokes the scheduler (favorites-service onChanged).
RemoveA(f) == /\ UserPre /\ fav[f].ex
              /\ Dec("user")
              /\ fav' = [fav EXCEPT ![f] = NoRow]
              /\ deleted' = [deleted EXCEPT ![f] = TRUE]
              /\ announced' = IF FixAnnounce THEN [announced EXCEPT ![f] = {}] ELSE announced
              /\ PokeIfFix
              /\ UNCHANGED <<site, inbox, inboxN, jobs, ledger, finN, engN,
                             intervalOn, startup, userEn, userAu, sv, cv, pacv,
                             up, booted, lockP, preBootJobFail>>

SetEnabled(f, b) ==                                \* service update :95-109 (PATCH enabled)
  /\ UserPre /\ fav[f].ex /\ fav[f].en # b
  /\ Dec("user")
  /\ fav' = [fav EXCEPT ![f].en = b]
  /\ userEn' = [userEn EXCEPT ![f] = b]
  /\ PokeIfFix                                    \* shipped: every update pokes
  /\ UNCHANGED <<site, inbox, inboxN, announced, jobs, ledger, finN, engN, intervalOn,
                 startup, deleted, userAu, sv, cv, pacv, up, booted, lockP, preBootJobFail>>

SetAuto(f, b) ==                                   \* PATCH autoDownload
  /\ UserPre /\ fav[f].ex /\ fav[f].au # b
  /\ Dec("user")
  /\ fav' = [fav EXCEPT ![f].au = b]
  /\ userAu' = [userAu EXCEPT ![f] = b]
  /\ PokeIfFix
  /\ UNCHANGED <<site, inbox, inboxN, announced, jobs, ledger, finN, engN, intervalOn,
                 startup, deleted, userEn, sv, cv, pacv, up, booted, lockP,
                 preBootJobFail>>

Ack(f, c) ==                                       \* inbox.ts:233 acknowledge
  /\ up /\ Free /\ bud.inbox > 0 /\ inbox[f][c] = "unseen"
  /\ Dec("inbox")
  /\ inbox' = [inbox EXCEPT ![f][c] = "seen"]
  /\ UNCHANGED <<fav, site, inboxN, announced, jobs, ledger, finN, engN, intervalOn, startup,
                 deleted, userEn, userAu, sv, cv, pacv, up, booted, lockK, lockP, preBootJobFail>>

CaughtUp ==                                        \* inbox.ts:246 caughtUp
  /\ up /\ Free /\ bud.inbox > 0 /\ \E f \in Favs, c \in Links : inbox[f][c] = "unseen"
  /\ Dec("inbox")
  /\ inbox' = [f \in Favs |-> [c \in Links |-> IF inbox[f][c] = "unseen" THEN "seen" ELSE inbox[f][c]]]
  /\ UNCHANGED <<fav, site, inboxN, announced, jobs, ledger, finN, engN, intervalOn, startup,
                 deleted, userEn, userAu, sv, cv, pacv, up, booted, lockK, lockP, preBootJobFail>>

\* 30 days elapse, hourly purge (assembly.ts:733-745, inbox.ts:250-252)
Purge(f, c) ==
  /\ up /\ Free /\ bud.purge > 0 /\ inbox[f][c] = "seen"
  /\ Dec("purge")
  /\ inbox' = [inbox EXCEPT ![f][c] = "none"]
  /\ UNCHANGED <<fav, site, inboxN, announced, jobs, ledger, finN, engN, intervalOn, startup,
                 deleted, userEn, userAu, sv, cv, pacv, up, booted, lockK, lockP, preBootJobFail>>

-----------------------------------------------------------------------------
(* ============================ upstream site ============================= *)

SiteAdd(f, c) ==                                   \* new chapter published
  /\ Free /\ bud.site > 0 /\ site[f][c] = -1
  /\ AssumeAppendOrder => \A d \in Links : site[f][d] >= 0 => Pos(d) < Pos(c)
  /\ Dec("site")
  /\ site' = [site EXCEPT ![f][c] = 0]
  \* ghost: published after this favorite's first seed
  \* (a chapter the seed already knows that the site drops and re-lists is not new)
  /\ fav' = IF fav[f].ex /\ fav[f].li # {} /\ c \notin {q[1] : q \in fav[f].li}
            THEN [fav EXCEPT ![f].lt = @ \cup {c}] ELSE fav
  /\ UNCHANGED <<inbox, inboxN, announced, jobs, ledger, finN, engN, intervalOn, startup,
                 deleted, userEn, userAu, sv, cv, pacv, up, booted, lockK, lockP, preBootJobFail>>

SiteDrop(f, c) ==                                  \* site removes a chapter (missing-check case)
  /\ Free /\ bud.site > 0 /\ site[f][c] >= 0
  /\ Dec("site")
  /\ site' = [site EXCEPT ![f][c] = -1]
  /\ UNCHANGED <<fav, inbox, inboxN, announced, jobs, ledger, finN, engN, intervalOn, startup,
                 deleted, userEn, userAu, sv, cv, pacv, up, booted, lockK, lockP, preBootJobFail>>

SiteRename(f, c) ==                                \* same link, new title
  /\ Free /\ bud.rename > 0 /\ site[f][c] >= 0
  /\ Dec("rename")
  /\ site' = [site EXCEPT ![f][c] = @ + 1]
  /\ UNCHANGED <<fav, inbox, inboxN, announced, jobs, ledger, finN, engN, intervalOn, startup,
                 deleted, userEn, userAu, sv, cv, pacv, up, booted, lockK, lockP, preBootJobFail>>

-----------------------------------------------------------------------------
(* ======================= download lane (queue.ts) ======================= *)

LaneClaim(j) ==                                    \* queue.ts:836-837 claim
  /\ up /\ Free /\ jobs[j].st \in {"queued", "retry"}
  /\ Cardinality(RunningJobs) < LaneSlots
  /\ FixLaneBootGate => booted
  /\ jobs' = [jobs EXCEPT ![j].st = "running", ![j].ph = "acq",
                          ![j].cl = IF FixFinalizeIdem THEN Min(@ + 1, 2) ELSE 0]
  /\ UNCHANGED <<fav, site, inbox, inboxN, announced, ledger, finN, engN, intervalOn, startup,
                 deleted, userEn, userAu, sv, cv, pacv, mv>>

\* download-lane.ts:753-764: pacer.acquire then createHooks (throws 'unknown
\* module' pre-boot -> catch :1006 -> failed kind 'net', TERMINAL).
LaneAcq(j) ==
  /\ up /\ Free /\ jobs[j].st = "running" /\ jobs[j].ph = "acq"
  \* FixFinalizeIdem = the F9 fix as shipped (story 39, download-lane.ts:1013-1050
  \* at fad175f), the first step of the handler, before the pacer and
  \* createHooks: a RE-claimed row (attempts > 1) whose chapter has a library
  \* file recorded after the row was created (libraryFilePathForChapter(...,
  \* job.createdAt), store.ts:1226-1244) completes the ledger (completeChapter,
  \* idempotent) and is marked done without downloading. Never keyed on the
  \* ledger (F16). Not modelled: the existsSync check (a recorded file that is
  \* gone from disk downloads again, which is wanted).
  /\ IF FixFinalizeIdem /\ jobs[j].cl > 1 /\ finN[jobs[j].f][jobs[j].c] > jobs[j].n0
     THEN /\ jobs' = [jobs EXCEPT ![j].st = "done", ![j].ph = "none"]
          /\ ledger' = [ledger EXCEPT ![jobs[j].f] = @ \cup {jobs[j].c}]
          /\ UNCHANGED <<pq, preBootJobFail>>
     ELSE IF booted
     THEN /\ pq' = Append(pq, [k |-> "job", p |-> BProc, j |-> j])
          /\ jobs' = [jobs EXCEPT ![j].ph = "pace"]
          /\ UNCHANGED <<preBootJobFail, ledger>>
     ELSE /\ jobs' = [jobs EXCEPT ![j].st = "failed", ![j].ph = "none"]
          /\ preBootJobFail' = TRUE
          /\ UNCHANGED <<pq, ledger>>
  /\ UNCHANGED <<fav, site, inbox, inboxN, announced, finN, engN, intervalOn, startup,
                 deleted, userEn, userAu, sv, cv, token, granted, up, booted, lockK, lockP, bud>>

\* runner.run() -> pack -> finalize + completeChapter (:943-969)
LaneRun(j) ==
  /\ up /\ Free /\ jobs[j].st = "running" /\ jobs[j].ph = "run"
  /\ \/ /\ jobs' = [jobs EXCEPT ![j].ph = "fin"]
        /\ ledger' = [ledger EXCEPT ![jobs[j].f] = @ \cup {jobs[j].c}]
        /\ finN' = [finN EXCEPT ![jobs[j].f][jobs[j].c] = Min(@ + 1, 3)]
        /\ UNCHANGED bud
     \/ /\ bud.dl > 0 /\ Dec("dl")                  \* image failures -> retry (:815-821, queue.ts:878)
        /\ jobs' = [jobs EXCEPT ![j].st = IF jobs[j].att + 1 < MaxAttempts THEN "retry" ELSE "failed",
                                ![j].att = @ + 1, ![j].ph = "none"]
        /\ UNCHANGED <<ledger, finN>>
     \/ /\ bud.dl > 0 /\ Dec("dl")                  \* ENOSPC/EACCES/rename/404/anti-bot -> failed
        /\ jobs' = [jobs EXCEPT ![j].st = "failed", ![j].ph = "none"]
        /\ UNCHANGED <<ledger, finN>>
  /\ UNCHANGED <<fav, site, inbox, inboxN, announced, engN, intervalOn, startup,
                 deleted, userEn, userAu, sv, cv, pacv, up, booted, lockK, lockP, preBootJobFail>>

\* handler finally { await hooks.dispose() } (:1012-1016) THEN applyOutcome
\* 'done' (queue.ts:874-875): an async gap between finalize and 'done'.
LaneDone(j) ==
  /\ up /\ Free /\ jobs[j].st = "running" /\ jobs[j].ph = "fin"
  /\ jobs' = [jobs EXCEPT ![j].st = "done", ![j].ph = "none"]
  /\ UNCHANGED <<fav, site, inbox, inboxN, announced, ledger, finN, engN, intervalOn, startup,
                 deleted, userEn, userAu, sv, cv, pacv, mv>>

JobUser(j) ==                                      \* retry-all / cancel / pause / resume
  /\ up /\ Free /\ bud.jobops > 0
  /\ Dec("jobops")
  /\ \/ /\ jobs[j].st \in {"failed", "cancelled"}   \* retry = chained fresh row (:281, :295-321)
        /\ FixLiveJobGuard => ~LiveJobFor(jobs[j].f, jobs[j].c)   \* replayed, no new row
        /\ jobs' = Append(jobs, [jobs[j] EXCEPT !.st = "queued", !.ph = "none", !.att = 0,
                                               !.cl = 0, !.n0 = N0(jobs[j].f, jobs[j].c)])
     \/ /\ jobs[j].st \in {"queued", "retry", "paused"}
        /\ jobs' = [jobs EXCEPT ![j].st = "cancelled"]
     \/ /\ jobs[j].st = "queued"
        /\ jobs' = [jobs EXCEPT ![j].st = "paused"]
     \/ /\ jobs[j].st = "paused"
        /\ jobs' = [jobs EXCEPT ![j].st = "queued"]
  /\ UNCHANGED <<fav, site, inbox, inboxN, announced, ledger, finN, engN, intervalOn, startup,
                 deleted, userEn, userAu, sv, cv, pacv, up, booted, lockK, lockP, preBootJobFail>>

-----------------------------------------------------------------------------

SysNext ==
  \/ Dispatch \/ Tick \/ Restart \/ Boot \/ Grant \/ Refill \/ BatchNext
  \/ \E p \in Procs : Acq(p) \/ Fetch(p) \/ C2(p) \/ C3(p) \/ JoinDone(p)
  \/ \E j \in 1..Len(jobs) : LaneClaim(j) \/ LaneAcq(j) \/ LaneRun(j) \/ LaneDone(j)

EnvNext ==
  \/ Crash \/ HardCrash \/ BatchStart \/ BatchCancel \/ CaughtUp
  \/ \E b \in BOOLEAN : SetInterval(b) \/ SetStartup(b)
  \/ \E f \in Favs : \/ RemoveA(f)
                     \/ \E b \in BOOLEAN : Add(f, b) \/ SetEnabled(f, b) \/ SetAuto(f, b)
                     \/ \E k \in {"check", "missing"} : CheckNow(f, k)
                     \/ \E c \in Links : Ack(f, c) \/ Purge(f, c) \/ SiteAdd(f, c)
                                         \/ SiteDrop(f, c) \/ SiteRename(f, c)
  \/ \E j \in 1..Len(jobs) : JobUser(j)

Next == SysNext \/ EnvNext

\* Fairness: every SYSTEM step is weakly fair (the event loop runs, timers
\* fire, the container restart policy restarts the process, bootstrap
\* finishes, the network eventually answers or times out). Environment
\* actions are unfair and finite (budgets).
Fairness ==
  \* Strong fairness where weak fairness lets a step starve in the model only.
  \* The event loop runs every ready continuation eventually (FIFO task
  \* queues), but a step guarded by lockK = "free" is disabled whenever another
  \* task holds the lock, and a scheduled-check loop (Fetch -> Dispatch -> Tick
  \* -> Dispatch ...) takes it at every other step. Under weak fairness the
  \* bootstrap and the download lane could then wait forever (story 31: the
  \* first liveness runs hit exactly that, README F15), so Boot and the pacer
  \* refill are strongly fair here and the lane steps in SpecLane. The check
  \* steps are the ones making progress in that loop and stay weakly fair.
  /\ WF_vars(Dispatch) /\ WF_vars(Tick) /\ WF_vars(Restart) /\ SF_vars(Boot)
  /\ WF_vars(Grant) /\ SF_vars(Refill) /\ WF_vars(BatchNext)
  /\ \A p \in Procs : WF_vars(Acq(p)) /\ WF_vars(Fetch(p)) /\ WF_vars(C2(p)) /\ WF_vars(C3(p))
                       /\ WF_vars(JoinDone(p))

LaneWF ==
  /\ WF_vars(\E j \in 1..Len(jobs) : LaneClaim(j))
  /\ WF_vars(\E j \in 1..Len(jobs) : LaneAcq(j))
  /\ WF_vars(\E j \in 1..Len(jobs) : LaneRun(j))
  /\ WF_vars(\E j \in 1..Len(jobs) : LaneDone(j))
LaneSF ==
  /\ SF_vars(\E j \in 1..Len(jobs) : LaneClaim(j))
  /\ SF_vars(\E j \in 1..Len(jobs) : LaneAcq(j))
  /\ SF_vars(\E j \in 1..Len(jobs) : LaneRun(j))
  /\ SF_vars(\E j \in 1..Len(jobs) : LaneDone(j))

\* Spec: configs whose properties do not depend on lane progress (safety,
\* L_Checked, L_Digest, L_Inboxed) use the cheaper WF lane form; weaker
\* fairness only adds behaviours, so a pass there is the stronger result.
\* SpecLane: the L_Delivered configs (gen_cfgs.py picks the SPECIFICATION).
Spec == Init /\ [][Next]_vars /\ Fairness /\ LaneWF
SpecLane == Init /\ [][Next]_vars /\ Fairness /\ LaneSF

-----------------------------------------------------------------------------
(* =============================== SAFETY ================================= *)

SlotCap == Cardinality(running) <= MaxConc
\* never two concurrent checks of the SAME favorite (scheduled vs manual vs batch)
SingleFlight == \A f \in Favs :
                  Cardinality({p \in Procs : chk[p].pc \notin {"idle", "join"} /\ chk[p].f = f}) <= 1
\* the same, for checkFavorite only (the detecting, enqueueing check); the
\* report-only checkMissing is excluded (it is not single-flighted)
SingleFlightDetect == \A f \in Favs :
                  Cardinality({p \in Procs : chk[p].pc \notin {"idle", "join"} /\ chk[p].f = f
                                             /\ chk[p].kind = "check"}) <= 1
\* idempotent detection
NoDupInbox     == \A f \in Favs, c \in Links : inboxN[f][c] <= 1
NoDupEngineJob == \A f \in Favs, c \in Links : engN[f][c] <= 1
NoReDownload   == \A f \in Favs, c \in Links : finN[f][c] <= 1
\* user intent is never silently reverted by a check
NoResurrect      == \A f \in Favs : deleted[f] => ~fav[f].ex
NoLostUserUpdate == \A f \in Favs : (fav[f].ex /\ ~deleted[f]) => (fav[f].en = userEn[f] /\ fav[f].au = userAu[f])
\* pacing: no two paced requests to the host within one interval
PacedSpacing == granted <= 1
\* first sweep not wasted on 'registry not ready'
FirstSweepNotWasted == ~wasted
\* queued auto-downloads are not burned by a restart before bootstrap
NoPreBootJobFail == ~preBootJobFail
\* scheduler can always make progress: a live favorite that is idle (and
\* interval>0) has SOME future dispatch trigger (timer or a completion)
NoStrandedFavorite ==
  (up /\ ~stopped /\ Free /\ intervalOn /\ (\E f \in Favs : Live(f) /\ f \notin running))
    => (timer \/ running # {})

\* story 34: the backlog listed when a pre-0.5 data dir is upgraded is never
\* fed to the inbox or downloaded (it is seeded as known instead)
\* story 48 review B1: a chapter published after the first seed is never seeded
\* (so it is diffed: inboxed / downloaded like any new chapter)
NoLateAbsorb == \A f \in Favs : fav[f].sl \cap fav[f].lt = {}
NoUpgradeFlood == InitUpgraded =>
  \A f \in InitFavs, c \in InitSite : engN[f][c] = 0 /\ inboxN[f][c] = 0

TypeOK ==
  /\ lockK \in {"free", "dispatch", "proc"}
  /\ running \subseteq Favs
  /\ \A f \in Favs : nd[f] \in {"none", "due", "wait"}
  /\ Range(waitQ) \subseteq {f \in Favs : nd[f] = "wait"}
  /\ token \in 0..Cap
  /\ granted \in 0..3

(* ============================== LIVENESS ================================ *)

Stable(f) == fav[f].ex /\ fav[f].en /\ intervalOn
\* every enabled favorite with interval>0 is checked (successfully) infinitely often
L_Checked == \A f \in Favs : (<>[]Stable(f)) => ([]<>okBit[f] /\ []<>~okBit[f])
\* a sweep tally is always eventually emitted (or lost to a crash)
L_Digest == tally ~> ~tally
\* a listed chapter of a stable favorite reaches the inbox
L_Inboxed == \A f \in Favs, c \in Links :
               (<>[](Stable(f) /\ site[f][c] >= 0 /\ c \notin fav[f].sl)) => <>(inbox[f][c] # "none")
\* a listed chapter of a stable auto-download favorite is eventually downloaded
\* (an artifact is finalized). Story 31: this used to read `c \in ledger[f]`,
\* but the engine's dual-write puts a chapter in the ledger when it is QUEUED
\* (FMD2 timing), so a job burned before boot (F10) still satisfied it.
\* story 48: an upgraded favorite's seed marker always clears (never pinned)
\* once the site lists anything (an empty listing keeps the marker by design:
\* there is nothing to seed and nothing new to suppress)
L_SeedClears == \A f \in Favs : (<>[](Stable(f) /\ SiteList(f) # {})) => <>~fav[f].sp
L_Delivered == \A f \in Favs, c \in Links :
               (<>[](Stable(f) /\ fav[f].au /\ site[f][c] >= 0 /\ c \notin fav[f].sl))
                 => <>(finN[f][c] > 0)

(* ======================= REACHABILITY WITNESSES ========================= *)
\* each must be VIOLATED by TLC (MC_witness_*.cfg)
W_Inboxed     == ~(\E f \in Favs, c \in Links : inbox[f][c] = "unseen")
W_Downloaded  == ~(\E f \in Favs, c \in Links :
                     c \in ledger[f] /\ inbox[f][c] # "none" /\ c \notin InitSite
                     /\ \E j \in 1..Len(jobs) : jobs[j].st = "done" /\ jobs[j].c = c)
\* an upgraded favorite was seeded and later downloaded a new chapter
W_UpgradeDl   == ~(\E f \in Favs, c \in Links : fav[f].sl # {} /\ c \notin fav[f].sl /\ finN[f][c] > 0)
W_Parallel    == ~(Cardinality(running) = 2)
W_BothChecked == ~(\A f \in Favs : okBit[f])
\* action witnesses (PROPERTY [][~Event]_vars must be violated)
\* digest emission = a scheduled completion that ends the sweep (scheduler.ts:294-305)
W_Digest      == [][~(running # {} /\ running' = {} /\ up' /\ lockK' = "dispatch"
                      /\ okBit' # okBit /\ \A g \in Favs : nd'[g] # "due")]_vars
W_Recovery    == [][~(\E f \in Favs : lastFailed[f] /\ ~lastFailed'[f])]_vars
W_RestartOk   == [][~(bud.crash < B_Crash /\ \E f \in Favs : okBit'[f] # okBit[f])]_vars
W_RenameNoop  == [][~(\E f \in Favs, c \in Links :
                        site[f][c] > 0 /\ <<c, 0>> \in fav[f].li /\ okBit'[f] # okBit[f]
                        /\ engN' = engN)]_vars
W_BatchDone   == [][~(bOn /\ ~bOn' /\ bq = <<>> /\ ~bCancel /\ up')]_vars
W_Purged      == [][~(\E f \in Favs, c \in Links : inbox[f][c] = "seen" /\ inbox'[f][c] = "none")]_vars
\* story 48: a pending seed whose merged links are still below the bar is
\* cleared through the SeedStreak escape (the never-pinned branch fires)
W_SeedEscape  == [][~(\E f \in Favs : fav[f].sp /\ fav'[f].ex /\ ~fav'[f].sp
                        /\ fav[f].cc > Cardinality({q[1] : q \in fav'[f].li}))]_vars
W_RetryDone   == [][~(\E j \in 1..Len(jobs) : jobs[j].att > 0 /\ jobs[j].st = "running"
                                               /\ jobs'[j].st = "done")]_vars

\* state bound for exploration
JobBound == Len(jobs) <= 6
=============================================================================
