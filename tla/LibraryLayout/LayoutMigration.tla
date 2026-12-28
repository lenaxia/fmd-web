-------------------------- MODULE LayoutMigration --------------------------
(***************************************************************************)
(* One-time boot layout migration  <module>/<manga>/<file> -> flat         *)
(* <manga>/<file>  (server/src/jobs/library/migrate.ts:83-218, called from *)
(* runtime/assembly.ts:703 on EVERY boot -- idempotent by detection).      *)
(*                                                                         *)
(* ABSTRACTIONS                                                            *)
(*  B1 Three old-layout ledger rows: 1=(A,"X",n1) 2=(B,"X",n1) 3=(A,"X",n2) *)
(*     -- the minimum for first-writer (A before B), duplicate suffix (B), *)
(*     and one series spanning two rows (A: 1 and 3) so that a crash       *)
(*     between two rows of the same series can split it.                   *)
(*  B2 The migration runs before the lanes start (assembly.ts:703 precedes *)
(*     the lane runner), so no finalize/rescan interleaves; the operator   *)
(*     acts only BETWEEN boots (initial-state nondeterminism + OpBetween). *)
(*  B3 Per row the code does existsSync(src), existsSync(target), mkdir,   *)
(*     rename, stat (migrate.ts:137-150). Steps: MigDecide (all reads +    *)
(*     decision), MigMkdir, MigRename -- a crash can land between each.    *)
(*     The ledger persist is ONE transaction after the loop (:170,         *)
(*     store.ts:583-608); prune runs after it (:178-180).                   *)
(*  B4 diskFolders is a NAME snapshot (:100-109): only the clean name "X"  *)
(*     matters for the foreign test (old module dirs are named A/B; a      *)
(*     title equal to a module id is an unmodelled edge, noted in README). *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets, TLC

CONSTANTS MaxCrash, MaxBoots, MaxFail, MaxOpBetween,
          FIX_MIG_JOURNAL,     \* durable per-row intent (target) written before the rename
          FIX_PRUNE_OWN_ONLY,  \* prune only dirs the migration emptied
          MUT_NO_COLLISION_CHECK, MUT_NO_CLAIM_SEED

Rows == {1, 2, 3}
RMod  == (1 :> "A") @@ (2 :> "B") @@ (3 :> "A")
RName == (1 :> "n1") @@ (2 :> "n1") @@ (3 :> "n2")
C == "X"
OLD == <<"old", "old">>
NOF == <<"none", "none">>
Folders == {<<C, t>> : t \in {"clean", "A", "B"}} \cup {<<"Z", "clean">>}
Names == {"n1", "n2"}
NPaths == {<<f, n>> : f \in Folders, n \in Names}
NoMod == "none"
USERF == 9        \* content id of an operator stray file

VARIABLES
  loc, oldFile, newDisk, newDirs, plan,          \* durable (db + fs)
  phase, idx, sub, claims, snapDirs, persist, tgt, runFail,  \* in-memory of one run
  crashes, boots, fails, opsB,
  initUnattrib, userDir, userDirPruned, strayTouched, prevDone, cleanRun, idemBad

dur == <<loc, oldFile, newDisk, newDirs, plan>>
vars == <<loc, oldFile, newDisk, newDirs, plan, phase, idx, sub, claims, snapDirs, persist, tgt,
          runFail, crashes, boots, fails, opsB, initUnattrib, userDir, userDirPruned,
          strayTouched, prevDone, cleanRun, idemBad>>

\* Initial disk: each old file present or already deleted by the operator;
\* optionally an unattributed "X/" (with or without a stray X/n1); optionally
\* an empty operator folder "Z/".
Init ==
  /\ loc = [i \in Rows |-> OLD] /\ plan = [i \in Rows |-> NOF]
  /\ oldFile \in [Rows -> BOOLEAN]
  /\ initUnattrib \in BOOLEAN
  /\ \E stray \in BOOLEAN :   \* an operator file at "X [B]/n1" (the slot row 2 targets)
       /\ newDisk = [p \in NPaths |-> IF stray /\ p = <<<<C, "B">>, "n1">> THEN USERF ELSE 0]
       /\ \E ud \in BOOLEAN :
            /\ userDir = ud
            /\ newDirs = (IF initUnattrib THEN {<<C, "clean">>} ELSE {})
                         \cup (IF ud THEN {<<"Z", "clean">>} ELSE {})
                         \cup (IF stray THEN {<<C, "B">>} ELSE {})
  /\ phase = "boot" /\ idx = 1 /\ sub = "decide" /\ claims = [f \in Folders |-> NoMod]
  /\ snapDirs = {} /\ persist = {} /\ tgt = NOF /\ runFail = FALSE
  /\ crashes = 0 /\ boots = 0 /\ fails = 0 /\ opsB = 0
  /\ userDirPruned = FALSE /\ strayTouched = FALSE /\ prevDone = <<>> /\ cleanRun = TRUE /\ idemBad = FALSE

IsOld(i) == loc[i] = OLD                                    \* isOldLayoutRow, :65-77

\* migrate.ts:85-109: claims seeded from rows already on the new layout
Boot ==
  /\ phase = "boot" /\ boots < MaxBoots
  /\ boots' = boots + 1 /\ phase' = "run" /\ idx' = 1 /\ sub' = "decide" /\ persist' = {}
  /\ claims' = [f \in Folders |->
        IF MUT_NO_CLAIM_SEED THEN NoMod
        ELSE LET own == {i \in Rows : loc[i] = f \/ (FIX_MIG_JOURNAL /\ IsOld(i) /\ plan[i] = f)}
             IN IF own = {} THEN NoMod ELSE RMod[CHOOSE i \in own : \A k \in own : i <= k]]
  /\ snapDirs' = newDirs
  /\ runFail' = FALSE /\ tgt' = NOF
  /\ UNCHANGED <<dur, crashes, fails, opsB, initUnattrib, userDir, userDirPruned, strayTouched, prevDone, cleanRun, idemBad>>

Folder(i) ==
  LET claimant == claims[<<C, "clean">>]
      foreign == (claimant # NoMod /\ claimant # RMod[i])
                 \/ (claimant = NoMod /\ <<C, "clean">> \in snapDirs)    \* :129-131
      sib == {k \in Rows \ {i} : RMod[k] = RMod[i] /\ (loc[k] # OLD \/ plan[k] # NOF)}
      sibF(k) == IF loc[k] # OLD THEN loc[k] ELSE plan[k]
  IN IF FIX_MIG_JOURNAL /\ plan[i] # NOF THEN plan[i]
     ELSE IF FIX_MIG_JOURNAL /\ sib # {} THEN sibF(CHOOSE k \in sib : TRUE)   \* per-series memory
     ELSE IF foreign THEN <<C, RMod[i]>> ELSE <<C, "clean">>             \* :132

Claim(f, i) == IF claims[f] = NoMod THEN [claims EXCEPT ![f] = RMod[i]] ELSE claims  \* :157-159

\* one row: reads + decision (:120-153)
MigDecide ==
  /\ phase = "run" /\ idx \in Rows /\ sub = "decide"
  /\ LET i == idx  f == Folder(i)  t == <<f, RName[i]>> IN
     IF ~IsOld(i) THEN /\ idx' = idx + 1 /\ UNCHANGED <<claims, persist, sub, tgt, plan>>   \* skipped
     ELSE IF FIX_MIG_JOURNAL /\ plan[i] # NOF /\ ~oldFile[i] /\ newDisk[t] = i
       THEN \* journal recovery: the rename already happened
            /\ persist' = persist \cup {<<i, f>>} /\ claims' = Claim(f, i)
            /\ idx' = idx + 1 /\ UNCHANGED <<sub, tgt, plan>>
     ELSE IF oldFile[i] /\ newDisk[t] # 0 /\ ~MUT_NO_COLLISION_CHECK
       THEN /\ idx' = idx + 1 /\ UNCHANGED <<claims, persist, sub, tgt, plan>>           \* collision :138-144
     ELSE IF oldFile[i]
       THEN /\ sub' = "mkdir" /\ tgt' = f
            /\ plan' = IF FIX_MIG_JOURNAL THEN [plan EXCEPT ![i] = f] ELSE plan
            /\ claims' = IF FIX_MIG_JOURNAL THEN Claim(f, i) ELSE claims
            /\ UNCHANGED <<idx, persist>>
       ELSE /\ persist' = persist \cup {<<i, f>>} /\ claims' = Claim(f, i)                \* repoint :151-153
            /\ idx' = idx + 1 /\ UNCHANGED <<sub, tgt, plan>>
  /\ UNCHANGED <<loc, oldFile, newDisk, newDirs, phase, snapDirs, runFail, crashes, boots, fails, opsB,
                 initUnattrib, userDir, userDirPruned, strayTouched, prevDone, cleanRun, idemBad>>

MigMkdir ==
  /\ phase = "run" /\ sub = "mkdir"
  /\ newDirs' = newDirs \cup {tgt} /\ sub' = "rename"
  /\ UNCHANGED <<loc, oldFile, newDisk, plan, phase, idx, claims, snapDirs, persist, tgt, runFail,
                 crashes, boots, fails, opsB, initUnattrib, userDir, userDirPruned, strayTouched, prevDone, cleanRun, idemBad>>

MigRename ==
  LET i == idx  t == <<tgt, RName[i]>> IN
  /\ phase = "run" /\ sub = "rename"
  /\ oldFile' = [oldFile EXCEPT ![i] = FALSE]
  /\ newDisk' = [newDisk EXCEPT ![t] = i]
  /\ strayTouched' = (strayTouched \/ newDisk[t] = USERF)
  /\ persist' = persist \cup {<<i, tgt>>} /\ claims' = Claim(tgt, i)
  /\ idx' = idx + 1 /\ sub' = "decide" /\ tgt' = NOF
  /\ UNCHANGED <<loc, newDirs, plan, phase, snapDirs, runFail, crashes, boots, fails, opsB,
                 initUnattrib, userDir, userDirPruned, prevDone, cleanRun, idemBad>>

\* renameSync/mkdirSync throws (EACCES, ENOSPC, EIO, EXDEV on a bind mount): :160-167
MigFail ==
  /\ phase = "run" /\ sub \in {"mkdir", "rename"} /\ fails < MaxFail
  /\ fails' = fails + 1 /\ runFail' = TRUE
  /\ idx' = idx + 1 /\ sub' = "decide" /\ tgt' = NOF
  /\ UNCHANGED <<loc, oldFile, newDisk, newDirs, plan, phase, claims, snapDirs, persist, crashes, boots, opsB,
                 initUnattrib, userDir, userDirPruned, strayTouched, prevDone, cleanRun, idemBad>>

HasFile(f) == \E n \in Names : newDisk[<<f, n>>] # 0
\* :170 one-transaction persist, then :178-180 prune (only if moved/repointed)
MigFinish ==
  /\ phase = "run" /\ idx \notin Rows /\ sub = "decide"
  /\ loc' = [i \in Rows |-> IF \E e \in persist : e[1] = i THEN (CHOOSE e \in persist : e[1] = i)[2] ELSE loc[i]]
  /\ LET pruned == IF persist = {} THEN {}
                   ELSE IF FIX_PRUNE_OWN_ONLY THEN {}  \* only the emptied old <module>/<manga> shells (not modelled)
                   ELSE {f \in newDirs : ~HasFile(f)}
     IN /\ newDirs' = newDirs \ pruned
        /\ userDirPruned' = (userDirPruned \/ <<"Z", "clean">> \in pruned)
  /\ phase' = "done"
  /\ LET snap == <<loc', oldFile, newDisk>> IN
       /\ idemBad' = (idemBad \/ (prevDone # <<>> /\ cleanRun /\ ~runFail /\ prevDone # snap))
       /\ prevDone' = snap
       /\ cleanRun' = ~runFail
  /\ UNCHANGED <<oldFile, newDisk, plan, idx, sub, claims, snapDirs, persist, tgt, runFail,
                 crashes, boots, fails, opsB, initUnattrib, userDir, strayTouched>>

\* crash / SIGTERM / OOM at any step boundary of a run; in-memory state lost
Crash ==
  /\ phase = "run" /\ crashes < MaxCrash
  /\ crashes' = crashes + 1 /\ phase' = "boot" /\ prevDone' = <<>>
  /\ UNCHANGED <<dur, idx, sub, claims, snapDirs, persist, tgt, runFail, boots, fails, opsB,
                 initUnattrib, userDir, userDirPruned, strayTouched, cleanRun, idemBad>>

\* a normal restart after a completed migration (re-runs it: idempotence)
Restart ==
  /\ phase = "done"
  /\ phase' = "boot"
  /\ UNCHANGED <<dur, idx, sub, claims, snapDirs, persist, tgt, runFail, crashes, boots, fails, opsB,
                 initUnattrib, userDir, userDirPruned, strayTouched, prevDone, cleanRun, idemBad>>

\* operator deletes an old-layout file between boots
OpBetween ==
  /\ phase \in {"boot", "done"} /\ opsB < MaxOpBetween
  /\ \E i \in Rows : oldFile[i] /\ oldFile' = [oldFile EXCEPT ![i] = FALSE]
  /\ opsB' = opsB + 1 /\ prevDone' = <<>>
  /\ UNCHANGED <<loc, newDisk, newDirs, plan, phase, idx, sub, claims, snapDirs, persist, tgt, runFail,
                 crashes, boots, fails, initUnattrib, userDir, userDirPruned, strayTouched, cleanRun, idemBad>>

Next == Boot \/ MigDecide \/ MigMkdir \/ MigRename \/ MigFail \/ MigFinish \/ Crash \/ Restart \/ OpBetween
Spec == Init /\ [][Next]_vars /\ WF_vars(Boot \/ MigDecide \/ MigMkdir \/ MigRename \/ MigFinish)

------------------------------------------------------------------------------
Done == phase = "done"
FileOf(i) == IF oldFile[i] THEN OLD ELSE
             IF \E p \in NPaths : newDisk[p] = i THEN (CHOOSE p \in NPaths : newDisk[p] = i)[1] ELSE NOF
\* every row whose file still exists points at it after a completed run
MigNoLostFile == Done => \A i \in Rows : FileOf(i) # NOF => FileOf(i) = loc[i]
\* rows of one (module, manga) share one folder
MigSeriesOneFolder == Done => \A i, k \in Rows :
   (RMod[i] = RMod[k] /\ loc[i] # OLD /\ loc[k] # OLD) => loc[i] = loc[k]
MigSeriesFilesOneFolder == Done => \A i, k \in Rows :
   (RMod[i] = RMod[k] /\ FileOf(i) \notin {OLD, NOF} /\ FileOf(k) \notin {OLD, NOF}) => FileOf(i) = FileOf(k)
MigUnique == \A i, k \in Rows : (RMod[i] # RMod[k] /\ loc[i] # OLD) => loc[i] # loc[k]
\* first writer (lowest id) keeps the clean name when nothing else claims it
MigFirstWriterClean == (Done /\ ~initUnattrib /\ loc[1] # OLD) => loc[1] = <<C, "clean">>
\* idempotence: a completed, failure-free run followed by a re-run leaves db+disk unchanged
MigIdempotent == ~idemBad
MigNoUserDirPrune == ~userDirPruned
MigStrayUntouched == ~strayTouched
MigTerminates == <>(phase = "done")

\* witnesses
NotMigrated == ~(Done /\ \A i \in Rows : loc[i] # OLD /\ FileOf(i) = loc[i]
                 /\ loc[1] = <<C, "clean">> /\ loc[2] = <<C, "B">>)
NotCrashRecovered == ~(Done /\ crashes > 0 /\ \A i \in Rows : FileOf(i) = loc[i] /\ loc[i] # OLD)
NotCollisionLeft == ~(Done /\ loc[2] = OLD /\ oldFile[2])
=============================================================================
