--------------------------- MODULE LibraryLayout ---------------------------
(***************************************************************************)
(* fmd-web library FOLDER CLAIM / FINALIZE / RECONCILE protocol.           *)
(*                                                                         *)
(* Code modelled (server/src):                                             *)
(*   runtime/download-lane.ts:719-1018  (the per-chapter handler)          *)
(*   jobs/library/store.ts:514-571      (resolveMangaFolder + persistence) *)
(*   jobs/library/store.ts:573-581      (distinctModuleIdsUnderPath)       *)
(*   jobs/library/store.ts:610-663      (recordLibraryFile upsert by path) *)
(*   jobs/library/layout.ts:45-71       (suffixedMangaFolder/isForeignClaim)*)
(*   jobs/library/finalize.ts:158-193   (stage -> relocate -> commit)      *)
(*   jobs/library/filenames.ts:345-355  (urlSegment: title -> segment)     *)
(*   jobs/library/reconcile.ts:104-199  (pure reconcile)                   *)
(*   runtime/library-file-state.ts:239-319 (rescan persist)                *)
(*   jobs/queue/queue.ts:22  (orphaned running rows -> retry at recovery)  *)
(* The one-time boot migration (migrate.ts) is modelled separately in      *)
(* LayoutMigration.tla (same directory).                                   *)
(*                                                                         *)
(* ABSTRACTIONS (and why they are sound for the properties checked):       *)
(*  A1 Node is single-threaded; every SYNC region of the code is one or    *)
(*     several TLA+ steps guarded by the `inSync` lock so no other JS      *)
(*     (other jobs, rescan) interleaves inside it.  Sync regions:          *)
(*     resolveMangaFolder (lane:915, all better-sqlite3 + fs *Sync) and    *)
(*     finalize+recordLibraryFile+completeChapter (lane:943-969, no await).*)
(*     The ONLY await between resolve and finalize is the pack (lane:928). *)
(*     External actors (operator, crash, storage failures) DO interleave   *)
(*     inside sync regions, at syscall boundaries.                         *)
(*  A2 Inside finalize, copy+fsync+relocate+rmdir(stage) are collapsed     *)
(*     into FStage: every intermediate state has the same observable       *)
(*     shape (a `.tmp-` entry in the target dir, nothing at the final      *)
(*     path).  The stage dir and the `.tmp-<tok>-<file>` pending file are  *)
(*     both "a tmp entry of job j in folder f".                            *)
(*  A3 File content is abstracted to the chapter identity <<series,name>>  *)
(*     (or "user" for an operator file, "partial" for half-written bytes). *)
(*     Byte-level corruption of the pack is the packer/validator model's   *)
(*     concern; finalize copies whatever it is given.                      *)
(*  A4 A fixed scenario universe: modules A,B; series s1=(A,"T"),          *)
(*     s2=(B,"T"), s3=(A,"T2") where urlSegment("T")=urlSegment("T2")="X" *)
(*     (e.g. "Fate/Zero" and "Re/Zero" -> "Zero", filenames.ts:346), and  *)
(*     s1 may be renamed upstream to "U" (segment "Y").  Chapter file      *)
(*     names n1/n2 are shared across series (the default template          *)
(*     '%NUMBERING% %CHAPTER%' gives "0001 Chapter 1" on every site).      *)
(*     Two modules, three series and two names are the minimum to exhibit  *)
(*     cross-module, same-module and same-sanitized-name collisions.       *)
(*  A5 All network outcomes (timeout/reset/DNS/4xx/429/5xx/anti-bot/hang/  *)
(*     truncated body) happen in the download phase BEFORE the folder is   *)
(*     resolved (lane:800-824); they collapse to NetRetry/NetFail.  A hang *)
(*     is a stutter (no step) -- covered by the absence of fairness on     *)
(*     the environment, and by the watchdog turning it into NetFail.       *)
(*  A6 legacy (pre-provenance) ledger rows and saveTo downloads are not    *)
(*     modelled: saveTo derives no folder (lane:912-919), legacy rows only *)
(*     arise from old versions (the migration model covers old rows).      *)
(*  A7 fsync / power loss: renames are treated as durable once returned    *)
(*     (fsyncDir is best-effort, finalize.ts:107).  An fsync FAILURE is a  *)
(*     thrown error = FStageFail.                                          *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets, TLC

CONSTANTS
  ActiveJobs,          \* subset of AllJobs exercised by the config
  FavSet,              \* series that are favorites (library_folder seam)
  Slots,               \* parallelChapters (lane:1024)
  MaxCrash, MaxNet, MaxStoreFail, MaxRetrigger, MaxOp, MaxRescan,
  AllowTitleChange,    \* upstream renames s1 "T" -> "U"
  OpKinds,             \* subset of {"rmfile","mvfile","dropuser","mkdir","rmtree","unfav"}
  \* FIX flags: the repaired protocol (all FALSE = the code as written)
  FIX_CLAIM,           \* atomic persisted (module,url)->folder claim at resolve, identity-checked
  FIX_STAGE_OUTSIDE,   \* stage outside the scan surface (no .tmp- in the tree)
  FIX_NO_NAME_RELINK,  \* reconcile: drop rule 2 (filename-only relink)
  FIX_NO_REPLACE_UNTRACKED, \* commit refuses to replace a file the ledger does not attribute to this series
  \* MUTANTS: remove a guard the (fixed) protocol relies on
  MUT_DIRECT_WRITE,    \* copy straight to the final path (no stage)
  MUT_NO_CLAIMANT_CHECK, \* isForeignClaim always FALSE / Free always TRUE
  MUT_NO_PERSISTED_LOOKUP, \* ignore persisted folder (fav/claim + own rows)
  MUT_IGNORE_DISKCLAIM,  \* unattributed on-disk folder is not a claim
  MUT_RESCAN_DELETE,   \* rescan deletes orphans
  MUT_RESCAN_GUESS     \* rescan relinks to an arbitrary candidate when ambiguous

NONE == "none"
NOF  == <<"none", "none">>          \* no folder
NOC  == <<"none", "none">>          \* no file content
NOP  == <<NOF, "none">>             \* no path
USER == <<"user", "-">>             \* operator-owned file
PARTIAL == <<"partial", "-">>       \* half-written bytes
Series   == {"s1", "s2", "s3"}
Modules  == {"A", "B"}
AllJobs  == {"j1", "j2", "j3", "j4", "j5"}
Mod      == ("s1" :> "A") @@ ("s2" :> "B") @@ ("s3" :> "A")
InitTitle == ("s1" :> "T") @@ ("s2" :> "T") @@ ("s3" :> "T2")
\* urlSegment(title) -- filenames.ts:345 (last '/'-segment, '?'/'#' cut)
Clean(t) == IF t = "U" THEN "Y" ELSE "X"
JobSer  == ("j1" :> "s1") @@ ("j2" :> "s1") @@ ("j3" :> "s2") @@ ("j4" :> "s3") @@ ("j5" :> "s1")
JobName == ("j1" :> "n1") @@ ("j2" :> "n2") @@ ("j3" :> "n1") @@ ("j4" :> "n1") @@ ("j5" :> "n1")
Chap(j) == <<JobSer[j], JobName[j]>>
Chaps   == {Chap(j) : j \in AllJobs}
Tags    == {"clean"} \cup Modules \cup Series
Folders == {<<c, t>> : c \in {"X", "Y"}, t \in Tags}
Names   == {"n1", "n2"}
Paths   == {<<f, n>> : f \in Folders, n \in Names}
IsSfx(f) == f[2] # "clean"

VARIABLES
  title, favNow, fav,       \* favorite rows + library_folder column (also the FIX claim table)
  ledger, nextId,           \* library_files rows
  dirs, everDirs, dirBy, disk, tmp,
  pc, jf, inSync,
  crashes, nets, sfails, retrig, ops, rescans, tchanged,
  \* ghosts
  wrote, firstF, justified, sJust, moved, clobOther, clobUser,
  badRelink, recorded, opMade, rescanWrote

vars == <<title, favNow, fav, ledger, nextId, dirs, everDirs, dirBy, disk, tmp,
          pc, jf, inSync, crashes, nets, sfails, retrig, ops, rescans, tchanged,
          wrote, firstF, justified, sJust, moved, clobOther, clobUser,
          badRelink, recorded, opMade, rescanWrote>>
ghosts == <<wrote, firstF, justified, sJust, moved, clobOther, clobUser,
            badRelink, recorded, opMade, rescanWrote>>
budgets == <<crashes, nets, sfails, retrig, ops, rescans, tchanged>>

Init ==
  /\ title = InitTitle /\ favNow = FavSet /\ fav = [s \in Series |-> NOF]
  /\ ledger = {} /\ nextId = 1
  /\ dirs = {} /\ everDirs = {} /\ dirBy = [f \in Folders |-> NONE]
  /\ disk = [p \in Paths |-> NOC] /\ tmp = {}
  /\ pc = [j \in AllJobs |-> IF j \in ActiveJobs THEN "idle" ELSE "off"]
  /\ jf = [j \in AllJobs |-> NOF] /\ inSync = NONE
  /\ crashes = 0 /\ nets = 0 /\ sfails = 0 /\ retrig = 0 /\ ops = 0 /\ rescans = 0 /\ tchanged = FALSE
  /\ wrote = [f \in Folders |-> {}] /\ firstF = [s \in Series |-> NOF]
  /\ justified = [s \in Series |-> TRUE] /\ sJust = [s \in Series |-> TRUE]
  /\ moved = FALSE /\ clobOther = FALSE /\ clobUser = FALSE /\ badRelink = FALSE
  /\ recorded = {} /\ opMade = {} /\ rescanWrote = FALSE

Busy == {j \in AllJobs : pc[j] \in {"dl", "packed", "staged", "committed"}}

\* Another series already occupies clean folder c (ghost truth, for FirstWriterClean)
Occ(c, s) == \/ (c \in dirs /\ dirBy[c] # s)
             \/ \E t \in Series \ {s} : t \in wrote[c] \/ fav[t] = c

------------------------------------------------------------------------------
(* Download phase: lane:734-824.  Claim of a lane slot (concurrency =      *)
(* parallelChapters, lane:1024); the image download; net outcomes.         *)
Download(j) ==
  /\ pc[j] = "idle" /\ Cardinality(Busy) < Slots
  /\ pc' = [pc EXCEPT ![j] = "dl"]
  /\ UNCHANGED <<title, favNow, fav, ledger, nextId, dirs, everDirs, dirBy, disk, tmp, jf, inSync>>
  /\ UNCHANGED budgets /\ UNCHANGED ghosts

\* lane:815-822 'retry' (image failures: timeout/reset/DNS/429/5xx/anti-bot/
\* truncated body) -> requeued; lane:804-808,823 cancel / hard 4xx -> failed.
NetRetry(j) ==
  /\ pc[j] = "dl" /\ nets < MaxNet
  /\ pc' = [pc EXCEPT ![j] = "idle"] /\ nets' = nets + 1
  /\ UNCHANGED <<title, favNow, fav, ledger, nextId, dirs, everDirs, dirBy, disk, tmp, jf, inSync>>
  /\ UNCHANGED <<crashes, sfails, retrig, ops, rescans, tchanged>> /\ UNCHANGED ghosts
NetFail(j) ==
  /\ pc[j] = "dl" /\ nets < MaxNet
  /\ pc' = [pc EXCEPT ![j] = "failed"] /\ nets' = nets + 1
  /\ UNCHANGED <<title, favNow, fav, ledger, nextId, dirs, everDirs, dirBy, disk, tmp, jf, inSync>>
  /\ UNCHANGED <<crashes, sfails, retrig, ops, rescans, tchanged>> /\ UNCHANGED ghosts

------------------------------------------------------------------------------
(* resolveMangaFolder -- store.ts:514-562 (faithful) / FIX_CLAIM variant.   *)
OwnRows(s) == {r \in ledger : r.mod = Mod[s] /\ r.ser = s /\ r.path[1] = r.manga}
NewestOwn(s) == CHOOSE r \in OwnRows(s) : \A r2 \in OwnRows(s) : r2.id <= r.id

FaithfulFolder(s) ==
  LET cl == <<Clean(title[s]), "clean">>
      \* store.ts:553 distinctModuleIdsUnderPath(root/clean) -- by recorded PATH
      claimants == {r.mod : r \in {x \in ledger : x.path[1] = cl}}
      diskClaim == cl \in dirs /\ ~MUT_IGNORE_DISKCLAIM               \* store.ts:554
      foreign == /\ ~MUT_NO_CLAIMANT_CHECK                            \* layout.ts:61-71
                 /\ IF claimants = {} THEN diskClaim ELSE \E x \in claimants : x # Mod[s]
      fresh == IF foreign THEN <<cl[1], Mod[s]>> ELSE cl              \* layout.ts:45
  IN IF s \in favNow /\ fav[s] # NOF /\ ~MUT_NO_PERSISTED_LOOKUP THEN <<fav[s], "persisted">> \* :525
     ELSE IF OwnRows(s) # {} /\ ~MUT_NO_PERSISTED_LOOKUP THEN <<NewestOwn(s).manga, "persisted">> \* :530-547
     ELSE <<fresh, "fresh">>                                          \* :551-561

FixFolder(s) ==
  LET c == Clean(title[s])
      Free(f) == MUT_NO_CLAIMANT_CHECK \/
                 (/\ \A t \in Series \ {s} : fav[t] # f
                  /\ (f \notin dirs \/ MUT_IGNORE_DISKCLAIM)
                  /\ \A r \in ledger : r.path[1] = f => r.ser = s)
      cands == <<<<c, "clean">>, <<c, Mod[s]>>, <<c, s>>>>
      pick == IF Free(cands[1]) THEN cands[1] ELSE IF Free(cands[2]) THEN cands[2] ELSE cands[3]
  IN IF fav[s] # NOF /\ ~MUT_NO_PERSISTED_LOOKUP THEN <<fav[s], "persisted">> ELSE <<pick, "fresh">>

Resolve(j) ==
  LET s == JobSer[j]
      r == IF FIX_CLAIM THEN FixFolder(s) ELSE FaithfulFolder(s)
      folder == r[1]
      cl == <<Clean(title[s]), "clean">>
      jst == ~IsSfx(folder) \/ Occ(cl, s)
  IN /\ pc[j] = "dl" /\ inSync = NONE
     /\ jf' = [jf EXCEPT ![j] = folder]
     \* setFavoriteLibraryFolder (store.ts:544,559, UPDATE-only: needs the favorite row)
     /\ fav' = IF FIX_CLAIM \/ s \in favNow THEN [fav EXCEPT ![s] = folder] ELSE fav
     /\ sJust' = IF r[2] = "fresh" THEN [sJust EXCEPT ![s] = jst] ELSE sJust
     /\ pc' = [pc EXCEPT ![j] = "packed"]       \* next: await pack (lane:928)
     /\ UNCHANGED <<title, favNow, ledger, nextId, dirs, everDirs, dirBy, disk, tmp, inSync>>
     /\ UNCHANGED budgets
     /\ UNCHANGED <<wrote, firstF, justified, moved, clobOther, clobUser, badRelink, recorded, opMade, rescanWrote>>

\* pack throws (ENOSPC in work dir, undecodable image, packer watchdog) AFTER
\* the folder was resolved & persisted (lane:928-940) -> job failed.
PackFail(j) ==
  /\ pc[j] = "packed" /\ inSync = NONE /\ sfails < MaxStoreFail
  /\ pc' = [pc EXCEPT ![j] = "failed"] /\ sfails' = sfails + 1
  /\ UNCHANGED <<title, favNow, fav, ledger, nextId, dirs, everDirs, dirBy, disk, tmp, jf, inSync>>
  /\ UNCHANGED <<crashes, nets, retrig, ops, rescans, tchanged>> /\ UNCHANGED ghosts

------------------------------------------------------------------------------
(* finalize -- finalize.ts:158-193, then recordLibraryFile (store.ts:610),   *)
(* one synchronous region (lane:943-969).                                    *)
Target(j) == <<jf[j], JobName[j]>>

\* finalize.ts:168-185: mkdir target dir, mkdir stage dir INSIDE it, copy, fsync, relocate.
FStage(j) ==
  LET f == jf[j] IN
  /\ pc[j] = "packed" /\ inSync = NONE
  /\ inSync' = j
  /\ dirs' = dirs \cup {f} /\ everDirs' = everDirs \cup {f}
  /\ dirBy' = IF f \in dirs THEN dirBy ELSE [dirBy EXCEPT ![f] = JobSer[j]]
  /\ tmp' = IF FIX_STAGE_OUTSIDE THEN tmp ELSE tmp \cup {<<f, j>>}
  /\ disk' = IF MUT_DIRECT_WRITE THEN [disk EXCEPT ![Target(j)] = PARTIAL] ELSE disk
  /\ pc' = [pc EXCEPT ![j] = "staged"]
  /\ UNCHANGED <<title, favNow, fav, ledger, nextId, jf>> /\ UNCHANGED budgets /\ UNCHANGED ghosts

\* ENOSPC / EACCES / EIO / fsync failure during finalize.ts:168-185:
\*  variant "nodir": mkdir of the target dir itself failed (nothing created)
\*  variant "residue": target+stage dir created, copy/fsync/relocate threw
\* Error propagates -> lane catch (lane:1006) -> job failed; NO cleanup.
FStageFail(j) ==
  LET f == jf[j] IN
  /\ pc[j] = "packed" /\ inSync = NONE /\ sfails < MaxStoreFail
  /\ sfails' = sfails + 1
  /\ \/ /\ UNCHANGED <<dirs, everDirs, dirBy, tmp, disk>>
     \/ /\ dirs' = dirs \cup {f} /\ everDirs' = everDirs \cup {f}
        /\ dirBy' = IF f \in dirs THEN dirBy ELSE [dirBy EXCEPT ![f] = JobSer[j]]
        /\ tmp' = IF FIX_STAGE_OUTSIDE THEN tmp ELSE tmp \cup {<<f, j>>}
        /\ disk' = IF MUT_DIRECT_WRITE THEN [disk EXCEPT ![Target(j)] = PARTIAL] ELSE disk
  /\ pc' = [pc EXCEPT ![j] = "failed"]
  /\ UNCHANGED <<title, favNow, fav, ledger, nextId, jf, inSync>>
  /\ UNCHANGED <<crashes, nets, retrig, ops, rescans, tchanged>> /\ UNCHANGED ghosts

CommitOK(j) ==
  LET p == Target(j) IN
  /\ jf[j] \in dirs
  /\ (FIX_STAGE_OUTSIDE \/ <<jf[j], j>> \in tmp)
  /\ FIX_NO_REPLACE_UNTRACKED =>
       (disk[p] = NOC \/ \E r \in ledger : r.path = p /\ r.ser = JobSer[j])

\* finalize.ts:189 renameSync(pending, target) -- REPLACES an existing target.
FCommit(j) ==
  LET p == Target(j)  s == JobSer[j]  f == jf[j]  old == disk[p] IN
  /\ pc[j] = "staged" /\ inSync = j /\ CommitOK(j)
  /\ disk' = [disk EXCEPT ![p] = Chap(j)]
  /\ tmp' = tmp \ {<<f, j>>}
  /\ clobOther' = (clobOther \/ (old \in Chaps /\ old[1] # s))
  /\ clobUser'  = (clobUser \/ old = USER)
  /\ wrote' = [wrote EXCEPT ![f] = @ \cup {s}]
  /\ firstF' = IF firstF[s] = NOF THEN [firstF EXCEPT ![s] = f] ELSE firstF
  /\ justified' = IF firstF[s] = NOF THEN [justified EXCEPT ![s] = sJust[s]] ELSE justified
  /\ moved' = (moved \/ (firstF[s] # NOF /\ firstF[s] # f))
  /\ pc' = [pc EXCEPT ![j] = "committed"]
  /\ UNCHANGED <<title, favNow, fav, ledger, nextId, dirs, everDirs, dirBy, jf, inSync>>
  /\ UNCHANGED budgets /\ UNCHANGED <<sJust, badRelink, recorded, opMade, rescanWrote>>

\* renameSync throws: ENOENT (operator removed dir/stage), EACCES, EIO, or the
\* FIX_NO_REPLACE_UNTRACKED refusal.  Forced when the commit cannot happen;
\* otherwise an injected storage failure.  Residue stays (no cleanup).
FCommitFail(j) ==
  /\ pc[j] = "staged" /\ inSync = j
  /\ \/ ~CommitOK(j) /\ UNCHANGED sfails
     \/ sfails < MaxStoreFail /\ sfails' = sfails + 1
  /\ pc' = [pc EXCEPT ![j] = "failed"] /\ inSync' = NONE
  /\ UNCHANGED <<title, favNow, fav, ledger, nextId, dirs, everDirs, dirBy, disk, tmp, jf>>
  /\ UNCHANGED <<crashes, nets, retrig, ops, rescans, tchanged>> /\ UNCHANGED ghosts

\* recordLibraryFile: INSERT ... ON CONFLICT(path) DO UPDATE (store.ts:626-638) --
\* the existing row (same id) is overwritten with the new module/manga/url.
FRecord(j) ==
  LET p == Target(j)
      row(id) == [id |-> id, mod |-> Mod[JobSer[j]], ser |-> JobSer[j], chap |-> Chap(j),
                  manga |-> jf[j], name |-> JobName[j], path |-> p, state |-> "downloaded"]
      hit == {r \in ledger : r.path = p}
  IN
  /\ pc[j] = "committed" /\ inSync = j
  /\ IF hit # {}
       THEN /\ ledger' = (ledger \ hit) \cup {row((CHOOSE r \in hit : TRUE).id)}
            /\ UNCHANGED nextId
       ELSE /\ ledger' = ledger \cup {row(nextId)} /\ nextId' = nextId + 1
  /\ recorded' = recorded \cup {Chap(j)}
  /\ pc' = [pc EXCEPT ![j] = "done"] /\ inSync' = NONE
  /\ UNCHANGED <<title, favNow, fav, dirs, everDirs, dirBy, disk, tmp, jf>>
  /\ UNCHANGED budgets
  /\ UNCHANGED <<wrote, firstF, justified, sJust, moved, clobOther, clobUser, badRelink, opMade, rescanWrote>>

\* SQLITE_FULL / SQLITE_IOERR / SQLITE_BUSY on the record write: the file is
\* committed but has no row; job failed (lane:1006).
FRecordFail(j) ==
  /\ pc[j] = "committed" /\ inSync = j /\ sfails < MaxStoreFail
  /\ sfails' = sfails + 1
  /\ pc' = [pc EXCEPT ![j] = "failed"] /\ inSync' = NONE
  /\ UNCHANGED <<title, favNow, fav, ledger, nextId, dirs, everDirs, dirBy, disk, tmp, jf>>
  /\ UNCHANGED <<crashes, nets, retrig, ops, rescans, tchanged>> /\ UNCHANGED ghosts

------------------------------------------------------------------------------
(* Crash / SIGTERM at any step boundary + restart.  queue.ts:22 -- orphaned *)
(* running rows re-enter as retry.  Boot recovery for the library: NONE --   *)
(* sweepLeftovers (finalize.ts:200) has no production caller (assembly.ts   *)
(* only runs migrateLibraryLayout).                                          *)
Crash ==
  /\ crashes < MaxCrash
  /\ crashes' = crashes + 1
  /\ pc' = [j \in AllJobs |-> IF pc[j] \in {"dl", "packed", "staged", "committed"} THEN "idle" ELSE pc[j]]
  /\ inSync' = NONE
  /\ tmp' = IF FIX_STAGE_OUTSIDE THEN {} ELSE tmp
  /\ UNCHANGED <<title, favNow, fav, ledger, nextId, dirs, everDirs, dirBy, disk, jf>>
  /\ UNCHANGED <<nets, sfails, retrig, ops, rescans, tchanged>> /\ UNCHANGED ghosts

\* User re-trigger: Retry on a failed row / Re-download on a done row (api
\* job transitions table) -- a retry of an already-applied operation.
Retrigger(j) ==
  /\ pc[j] \in {"failed", "done"} /\ retrig < MaxRetrigger
  /\ retrig' = retrig + 1
  /\ pc' = [pc EXCEPT ![j] = "idle"]
  /\ UNCHANGED <<title, favNow, fav, ledger, nextId, dirs, everDirs, dirBy, disk, tmp, jf, inSync>>
  /\ UNCHANGED <<crashes, nets, sfails, ops, rescans, tchanged>> /\ UNCHANGED ghosts

\* Upstream renames the manga (payload.mangaTitle changes; url = identity).
TitleChange ==
  /\ AllowTitleChange /\ ~tchanged
  /\ tchanged' = TRUE /\ title' = [title EXCEPT !["s1"] = "U"]
  /\ UNCHANGED <<favNow, fav, ledger, nextId, dirs, everDirs, dirBy, disk, tmp, pc, jf, inSync>>
  /\ UNCHANGED <<crashes, nets, sfails, retrig, ops, rescans>> /\ UNCHANGED ghosts

------------------------------------------------------------------------------
(* Operator mutating the tree (any interleaving point, incl. inside sync).  *)
OpStep(kind) == /\ kind \in OpKinds /\ ops < MaxOp /\ ops' = ops + 1
OpUnchangedBase == UNCHANGED <<title, ledger, nextId, pc, jf, inSync>>
                   /\ UNCHANGED <<crashes, nets, sfails, retrig, rescans, tchanged>>
OpRmFile(p) ==
  /\ OpStep("rmfile") /\ disk[p] # NOC
  /\ disk' = [disk EXCEPT ![p] = NOC]
  /\ OpUnchangedBase /\ UNCHANGED <<favNow, fav, dirs, everDirs, dirBy, tmp>> /\ UNCHANGED ghosts
OpMvFile(p, f2) ==
  /\ OpStep("mvfile") /\ disk[p] # NOC /\ f2 \in dirs /\ f2 # p[1]
  /\ disk[<<f2, p[2]>>] = NOC
  /\ disk' = [disk EXCEPT ![p] = NOC, ![<<f2, p[2]>>] = disk[p]]
  /\ OpUnchangedBase /\ UNCHANGED <<favNow, fav, dirs, everDirs, dirBy, tmp>> /\ UNCHANGED ghosts
OpDropUser(p) ==
  /\ OpStep("dropuser") /\ p[1] \in dirs /\ disk[p] = NOC
  /\ disk' = [disk EXCEPT ![p] = USER]
  /\ OpUnchangedBase /\ UNCHANGED <<favNow, fav, dirs, everDirs, dirBy, tmp>> /\ UNCHANGED ghosts
\* an unattributed folder with a clean name the app has never used
OpMkdir(f) ==
  /\ OpStep("mkdir") /\ ~IsSfx(f) /\ f \notin everDirs
  /\ \A r \in ledger : r.path[1] # f
  /\ \A s \in Series : fav[s] # f
  /\ dirs' = dirs \cup {f} /\ everDirs' = everDirs \cup {f} /\ dirBy' = [dirBy EXCEPT ![f] = "op"]
  /\ opMade' = opMade \cup {f}
  /\ OpUnchangedBase /\ UNCHANGED <<favNow, fav, disk, tmp>>
  /\ UNCHANGED <<wrote, firstF, justified, sJust, moved, clobOther, clobUser, badRelink, recorded, rescanWrote>>
OpRmTree(f) ==
  /\ OpStep("rmtree") /\ f \in dirs
  /\ dirs' = dirs \ {f}
  /\ disk' = [p \in Paths |-> IF p[1] = f THEN NOC ELSE disk[p]]
  /\ tmp' = {t \in tmp : t[1] # f}
  /\ opMade' = opMade \ {f}     \* a removed operator folder is no longer a claim
  /\ OpUnchangedBase /\ UNCHANGED <<favNow, fav, everDirs, dirBy>>
  /\ UNCHANGED <<wrote, firstF, justified, sJust, moved, clobOther, clobUser, badRelink, recorded, rescanWrote>>
\* deleteFavorite (store.ts:460) -- removes the library_folder too
OpUnfav(s) ==
  /\ OpStep("unfav") /\ s \in favNow /\ ~FIX_CLAIM
  /\ favNow' = favNow \ {s} /\ fav' = [fav EXCEPT ![s] = NOF]
  /\ OpUnchangedBase /\ UNCHANGED <<dirs, everDirs, dirBy, disk, tmp>> /\ UNCHANGED ghosts

------------------------------------------------------------------------------
(* Rescan -- library-file-state.ts:239-319 over reconcile.ts:104-199.       *)
(* walkTree(skipDotfiles) is synchronous (fs-walk.ts:59): one atomic step. *)
DiskPaths == {p \in Paths : disk[p] # NOC}

RECURSIVE Fold(_, _, _)
Fold(pend, claimed, acc) ==
  IF pend = {} THEN acc ELSE
  LET r == CHOOSE x \in pend : \A y \in pend : x.id <= y.id      \* ascending id, :136
      conv == <<r.manga, r.name>>                                   \* rule 1, :141
      cands == {p \in DiskPaths : p \notin claimed /\ p[2] = r.name} \* rule 2, :157
      tgt == IF disk[conv] # NOC /\ conv \notin claimed THEN conv
             ELSE IF ~FIX_NO_NAME_RELINK /\ Cardinality(cands) = 1 THEN CHOOSE p \in cands : TRUE
             ELSE IF MUT_RESCAN_GUESS /\ cands # {} THEN CHOOSE p \in cands : TRUE
             ELSE NOP
  IN Fold(pend \ {r}, IF tgt = NOP THEN claimed ELSE claimed \cup {tgt}, acc @@ (r.id :> tgt))

Rescan ==
  /\ rescans < MaxRescan /\ inSync = NONE
  /\ rescans' = rescans + 1
  /\ LET present == {r \in ledger : disk[r.path] # NOC}                \* pass 1
         claimed0 == {r.path : r \in present}
         res == Fold(ledger \ present, claimed0, <<>>)
         newPath(r) == IF r \in present THEN r.path ELSE IF res[r.id] = NOP THEN r.path ELSE res[r.id]
         newState(r) == IF r \in present \/ res[r.id] # NOP THEN "downloaded" ELSE "missing"
         relinked == {r \in ledger : r \notin present /\ res[r.id] # NOP}
         claimedAll == claimed0 \cup {res[r.id] : r \in relinked}
     IN /\ ledger' = {[r EXCEPT !.path = newPath(r), !.state = newState(r)] : r \in ledger}
        /\ badRelink' = (badRelink \/ \E r \in relinked : disk[res[r.id]] # r.chap)
        /\ IF MUT_RESCAN_DELETE
             THEN /\ disk' = [p \in Paths |-> IF p \in claimedAll THEN disk[p] ELSE NOC]
                  /\ rescanWrote' = (rescanWrote \/ DiskPaths \ claimedAll # {})
             ELSE UNCHANGED <<disk, rescanWrote>>
  /\ UNCHANGED <<title, favNow, fav, nextId, dirs, everDirs, dirBy, tmp, pc, jf, inSync>>
  /\ UNCHANGED <<crashes, nets, sfails, retrig, ops, tchanged>>
  /\ UNCHANGED <<wrote, firstF, justified, sJust, moved, clobOther, clobUser, recorded, opMade>>

------------------------------------------------------------------------------
JobStep(j) == Download(j) \/ Resolve(j) \/ FStage(j) \/ FCommit(j) \/ FRecord(j)
              \/ (pc[j] = "staged" /\ inSync = j /\ ~CommitOK(j) /\ FCommitFail(j))
EnvStep(j) == NetRetry(j) \/ NetFail(j) \/ PackFail(j) \/ FStageFail(j)
              \/ FCommitFail(j) \/ FRecordFail(j) \/ Retrigger(j)
OpAny ==
  \/ \E p \in Paths : OpRmFile(p) \/ OpDropUser(p)
  \/ \E p \in Paths, f2 \in Folders : OpMvFile(p, f2)
  \/ \E f \in Folders : OpMkdir(f) \/ OpRmTree(f)
  \/ \E s \in Series : OpUnfav(s)

Next ==
  \/ \E j \in ActiveJobs : JobStep(j) \/ EnvStep(j)
  \/ Crash \/ TitleChange \/ OpAny \/ Rescan

Fairness == \A j \in ActiveJobs : WF_vars(JobStep(j))
Spec == Init /\ [][Next]_vars /\ Fairness

------------------------------------------------------------------------------
(* SAFETY *)
UniqueFolder        == \A f \in Folders : Cardinality(wrote[f]) <= 1
FirstWriterClean    == \A s \in Series : (firstF[s] # NOF /\ IsSfx(firstF[s])) => justified[s]
FolderStable        == ~moved
NoPartialAtFinal    == \A p \in Paths : disk[p] # PARTIAL
ScanSurfaceClean    == tmp = {}
NoResidueAfterRecovery == \A t \in tmp : inSync = t[2]
NoWrongRelink       == ~badRelink
LedgerNoLoss        == \A c \in recorded : \E r \in ledger : r.chap = c
NoClobberOther      == ~clobOther
NoUserOverwrite     == ~clobUser
UnattributedRespected == \A f \in opMade : wrote[f] = {}
ReconcileNoDiskWrite == ~rescanWrote
\* ComicInfo Series = folder: lane:924-927 and :944 read the SAME local
\* effectiveManga -> holds by construction (jf[j] is both); not a variable.

(* LIVENESS *)
AllDone        == <>(\A j \in ActiveJobs : pc[j] = "done")
EventuallyQuiet == <>[](\A j \in ActiveJobs : pc[j] \in {"done", "failed"})

(* REACHABILITY WITNESSES (TLC must find a violation) *)
HappyDone == \A j \in ActiveJobs : pc[j] = "done" /\ disk[Target(j)] = Chap(j)
               /\ \E r \in ledger : r.chap = Chap(j) /\ r.path = Target(j)
NotHappyDone == ~HappyDone
DupSuffixed == /\ firstF["s1"] = <<"X", "clean">> /\ firstF["s2"] = <<"X", "B">>
               /\ \A j \in ActiveJobs : pc[j] = "done"
NotDupSuffixed == ~DupSuffixed
TitleStable == tchanged /\ pc["j2"] = "done" /\ firstF["s1"] = <<"X", "clean">> /\ ~moved
NotTitleStable == ~TitleStable
RecoveredAfterCrash == crashes > 0 /\ \A j \in ActiveJobs : pc[j] = "done"
NotRecoveredAfterCrash == ~RecoveredAfterCrash
CorrectRelink == \E r \in ledger : r.path # <<r.manga, r.name>> /\ disk[r.path] = r.chap
NotCorrectRelink == ~CorrectRelink
MissingReported == \E r \in ledger : r.state = "missing" /\ disk[r.path] = NOC
NotMissingReported == ~MissingReported
UnattribSuffixed == \E f \in opMade : \E s \in Series : firstF[s] = <<f[1], Mod[s]>>
NotUnattribSuffixed == ~UnattribSuffixed
=============================================================================
