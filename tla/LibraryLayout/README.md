# LibraryLayout — folder claim / finalize / reconcile / layout migration

Two specs:

- `LibraryLayout.tla`: the normal download path. Covers `resolveMangaFolder` (claim), the pack await, the synchronous `finalize`+`recordLibraryFile` block, rescan/reconcile, the operator, crashes and storage failures.
- `LayoutMigration.tla`: the boot-time `<module>/<manga>/` → `<manga>/` migration (`migrate.ts`).

The code is modelled as it is written. Where the code and `docs/DESIGN-NORTHSTAR.md` disagree, this README says so. All constants are produced by `gen_cfgs.py`. `run.sh` runs every `MC_*.cfg` and writes one line per config to `results/SUMMARY.txt`, with the full TLC traces in `results/<cfg>.out`.

```
. /workspace/.local/fmd-dev-env.sh
python3 gen_cfgs.py && ./run.sh                 # all 45 configs, ~20 min on 2 workers
./run.sh MC_f1_race_crossmodule.cfg             # one config
node_modules/.bin/vitest run server/test/tla-repro/library-layout-findings.test.ts   # from repo root
```

## The protocol (code, plain words)

1. **Download.** A lane slot (`parallelChapters`, `download-lane.ts:1024`) downloads the images. Every network outcome happens here, before anything touches the library.
2. **Resolve** (`store.ts:514-562`, called from `lane:915`, synchronous). The folder is picked in this order:
   1. the favorite's persisted `library_folder`;
   2. otherwise the folder of this (module, url)'s newest ledger row;
   3. otherwise the clean `urlSegment(title)`, suffixed `<clean> [<module>]` when `isForeignClaim` holds. That is: a different module has a ledger row whose path is under `<root>/<clean>/`, or the folder exists on disk with no ledger claimant.

   The result is persisted only onto an existing favorite row. For a non-favorite, nothing records the claim until a ledger row exists.
3. **`await pack`** (`lane:928`). This is the only await between resolve and finalize: the claim window.
4. **Finalize + record** (`lane:943-969`, one synchronous region):
   - `mkdir <root>/<folder>`;
   - `mkdir <root>/<folder>/.tmp-<tok>-stage/` (inside the series folder);
   - copy and fsync;
   - rename to `<folder>/.tmp-<tok>-<file>`, then `rmdir` the stage;
   - `rename` to `<folder>/<file>`, which **replaces** any existing file;
   - `recordLibraryFile`: `INSERT … ON CONFLICT(path) DO UPDATE` overwrites the row already at that path.

   Errors propagate to the lane (`lane:1006`) and nothing is cleaned up. `sweepLeftovers` has **no production caller**.
5. **Crash.** On restart, running jobs are retried (`queue.ts:22`). Boot runs only `migrateLibraryLayout` (`assembly.ts:703`).
6. **Rescan** (`library-file-state.ts:239`, synchronous walk that skips dotfiles) runs the pure reconcile (`reconcile.ts`) in three passes:
   1. present at the recorded path;
   2. rule 1: `<row.manga>/<row.fileName>`;
   3. rule 2: exactly one unclaimed file with the same **basename anywhere** → the row is **re-pointed** (`relinkLibraryFile`). Otherwise the row is marked missing.

## Properties

Safety, in `LibraryLayout.tla`. Ghost variables record what actually happened.

| Property | Meaning |
|---|---|
| UniqueFolder | Two different (module, url) series never write into the same folder. |
| FirstWriterClean | A series only ends up suffixed if, when it computed its folder, the clean name was really occupied by another series or by an unattributed operator folder. |
| FolderStable | A series never commits into a different folder from its first commit (covers title change, a collision found later, restart, unfavorite). |
| NoPartialAtFinal | No half-written bytes ever sit at a final path. |
| ScanSurfaceClean | No `.tmp-` entry is ever in the library tree (northstar: "temp-stage outside the scan surface"). |
| NoResidueAfterRecovery | A `.tmp-` entry exists only while its own finalize is running, so nothing survives a crash or failure. |
| NoWrongRelink | Rescan never re-points a row at a file whose content is a different chapter. |
| LedgerNoLoss | Every recorded chapter keeps a ledger row. |
| NoClobberOther | A commit never replaces a different series' file. |
| NoUserOverwrite | A commit never replaces an operator file. |
| UnattributedRespected | The app never writes into an unattributed folder the operator created. |
| ReconcileNoDiskWrite | Rescan never deletes, moves or renames files. |

Two more properties hold by construction and have no TLA+ variable:

- ComicInfo Series = folder: `lane:924-944` uses the same `effectiveManga` local for both.
- The file is either present or reported missing: rescan sets `state='missing'` on every row it does not mark present or re-point.

Safety, in `LayoutMigration.tla`:

| Property | Meaning |
|---|---|
| MigNoLostFile | After a completed run, every row whose file exists points at it. |
| MigSeriesOneFolder / MigSeriesFilesOneFolder | One module's rows (and their files) share one folder. |
| MigUnique | Different modules get different folders. |
| MigFirstWriterClean | The lowest id keeps the clean name unless an unattributed folder exists. |
| MigIdempotent | A completed run with no failures, followed by a re-run, leaves the DB and disk unchanged. |
| MigNoUserDirPrune | The migration never removes the operator's folders. |
| MigStrayUntouched | The migration never touches an operator's stray file. |

### Liveness and fairness

| Property | Config | Fairness / finite-failure assumption |
|---|---|---|
| `AllDone` (every active job reaches done) | `MC_faithful_happy`, `MC_fixed_happy` | WF on each job's own steps (Download, Resolve, FStage, FCommit, the forced FCommitFail, FRecord). All failure budgets are 0. |
| `EventuallyQuiet` (every job ends done or failed) | `MC_faithful_holds`, `MC_fixed_*`, `MC_faithful_dup_job` | Same WF. Crashes, network failures, storage failures, re-triggers and operator actions are each bounded by a CONSTANT budget, so all failures eventually stop. |
| `MigTerminates` (the migration reaches done) | `MC_mig_fixed` | WF on Boot, Decide, Mkdir, Rename, Finish. Crashes, failures and boots are bounded. |

The environment (operator, crash, failures) has no fairness. A hang is a stutter: no liveness claim is made while the hang lasts, and the packer and runner watchdogs turn it into NetFail or PackFail.

### FIX and MUTANT flags

FIX flags (the minimal repairs that make every property hold in `MC_fixed_*` and `MC_mig_fixed`):

| Flag | Repair |
|---|---|
| `FIX_CLAIM` | A persisted (module, url) → folder claim for every series, written atomically at resolve (not only for favorites). A folder is free only if no other series claims it, it is not on disk, and no other series' rows sit under it. Same-module identity counts, and further suffixes are tried in turn. |
| `FIX_STAGE_OUTSIDE` | Stage under the data dir on the same filesystem, outside the library root. |
| `FIX_NO_NAME_RELINK` | Drop reconcile rule 2. |
| `FIX_NO_REPLACE_UNTRACKED` | The commit refuses to replace a file the ledger does not attribute to this series. |
| `FIX_MIG_JOURNAL` | A durable per-row migration target written before the rename, plus a per-series folder memory across boots. |
| `FIX_PRUNE_OWN_ONLY` | Prune only the old module shells. |

MUTANT flags each remove a guard from the FIXED model, and TLC must find a violation (all do):

| Mutant | Property violated |
|---|---|
| `MUT_DIRECT_WRITE` | NoPartialAtFinal |
| `MUT_NO_CLAIMANT_CHECK` | UniqueFolder |
| `MUT_NO_PERSISTED_LOOKUP` | FolderStable (title change) |
| `MUT_IGNORE_DISKCLAIM` | UnattributedRespected |
| `MUT_RESCAN_DELETE` | ReconcileNoDiskWrite |
| `MUT_RESCAN_GUESS` | NoWrongRelink |
| `stage_inside` | NoResidueAfterRecovery |
| `replace_untracked` | NoUserOverwrite |
| `MUT_NO_COLLISION_CHECK` | MigStrayUntouched |
| `MUT_NO_CLAIM_SEED` | MigUnique |

Note: `MC_mutant_no_claimant_check` must also switch off `FIX_NO_REPLACE_UNTRACKED`. With it on, that defence by itself stops the collision before the same-path overwrite.

## Results

TLC 2 workers, run 2026-12-27. Full lines are in `results/SUMMARY.txt`. A trace of N states means the witness or counterexample is N states long.

| Config | Distinct states | Time | Result |
|---|---|---|---|
| MC_faithful_happy (AllDone) | 242 | 8s | holds |
| MC_faithful_holds (NoPartialAtFinal, ReconcileNoDiskWrite, UnattributedRespected, NoClobberOther, EventuallyQuiet; every failure kind, every op, title change) | 142,070 | 227s | holds |
| MC_faithful_title_change (FolderStable, UniqueFolder, FirstWriterClean with title change + unfavorite + rmtree) | 504 | 10s | holds |
| MC_faithful_dup_job (duplicate job for the same chapter, crash, retrigger) | 327 | 8s | holds |
| MC_fixed_happy / _concurrency / _failures / _operator (all 12 invariants + liveness) | 1,607 / 129,096 / 21,086 / 24,948 | 11s / 224s / 44s / 55s | all hold |
| MC_mig_fixed (all 8 migration invariants + MigTerminates, 2 crashes, 1 failure, 1 op, 4 boots) | 84,828 | 31s | holds |
| MC_f1 … MC_f7, MC_mig_f8 … MC_mig_f10b | see the findings below | 5-10s each | violated (expected) |
| 10 mutants | 8 – 3,042 | 6-9s each | all violated (expected) |

Reachability witnesses (each `~Success` invariant violated; length of the witness trace):

| Witness | Trace states |
|---|---|
| happy: 2 parallel chapters done, files + rows (`MC_witness_happy`) | 11 |
| duplicate title → `X` and `X [B]` (`MC_witness_dup_suffixed`) | 11 |
| title change, folder kept (`MC_witness_title_stable`) | 7 |
| crash mid-finalize → recovered and done (`MC_witness_crash_recovered`) | 7 |
| correct rescan relink after an operator move (`MC_witness_correct_relink`) | 9 |
| missing reported after an operator delete (`MC_witness_missing_reported`) | 8 |
| unattributed operator folder → newcomer suffixed (`MC_witness_unattrib_suffixed`) | 6 |
| migration complete, A clean, B suffixed (`MC_mig_witness_migrated`) | 12 |
| collision left in place (`MC_mig_witness_collision_left`) | 6 |
| FIXED migration recovers from a crash (`MC_mig_witness_crash_recovered`) | 14 |

## Findings (faithful model)

Every finding below is reproduced by a test in `server/test/tla-repro/library-layout-findings.test.ts`. The tests assert the **current** buggy behaviour, so all 10 pass today. A test going red means the bug was fixed.

**F1 — REAL BUG: cross-module claim race during the pack await.** Configs: `MC_f1*`; violates UniqueFolder, NoClobberOther, LedgerNoLoss.
- *Scenario:* `parallelChapters ≥ 2`. Chapter 1 of "Naruto" from site A and chapter 1 from site B both finish downloading. Both run `resolveMangaFolder` before either finalizes. Neither sees a row or a folder (`store.ts:553-554`), so both get `Naruto`.
- *Effect:* B's commit rename replaces A's `0001 Chapter 1.cbz` (`finalize.ts:189`). B's `recordLibraryFile` then takes over A's row through `ON CONFLICT(path)` (`store.ts:628`). A's chapter is gone from disk and from the ledger, while `downloaded_chapters` still says it was downloaded. The two series are merged into one folder for good.
- *Cause:* the claim is only visible through ledger rows and the folder on disk, and both appear only at finalize.

**F2 — REAL BUG: same module, distinct series, same folder.** Config: `MC_f2`; violates UniqueFolder.
- *Cause:* `isForeignClaim` compares module ids only (`layout.ts:70`). `urlSegment(title)` (`filenames.ts:346`) keeps only the last `/`-segment and drops everything after `?` or `#`, so "Fate/Zero" and "Re/Zero" both become `Zero`. It also truncates to 80 characters.
- *Effect:* two series from one site share a folder and overwrite each other's same-named chapters, just like F1. No concurrency is needed. ComicInfo Series becomes `Zero` for both.
- The code comment accepts same-name collisions *across sites*, but not this case.

**F3 — REAL BUG: a favorite's persisted claim is invisible to other modules.** Config: `MC_f3`.
- *Scenario:* favorite A resolves and persists `library_folder='Naruto'`. Its pack then fails (ENOSPC, bad image), so no folder or row exists yet. B resolves `Naruto` too. When A is retried, step 1 returns `Naruto`, and both write into one folder.
- *Cause:* step 3 never reads other favorites' `library_folder` values.

**F4 — REAL BUG: a non-favorite series moves to `<manga> [own module]`.** Configs: `MC_f4` (FolderStable), `MC_f4b` (FirstWriterClean).
- *Scenario:* the first finalize created `Naruto/` (and maybe committed the file), then crashed or failed. Possible failures: SIGKILL after the commit, SQLITE_FULL in `recordLibraryFile`, ENOSPC/EACCES during the stage.
- *Effect:* the retry sees its own folder with no claimant, treats it as unattributed (`layout.ts:66-68`), and suffixes itself. The series is split, the first file is left without a row, and the "first writer" has lost the clean name to itself.
- Favorites are not affected, because their folder was persisted at resolve.

**F5 — REAL BUG (contradicts docs): staging inside the scan surface, never swept.** Configs: `MC_f5` (NoResidueAfterRecovery), `MC_f5b` (ScanSurfaceClean).
- `finalize.ts:169,182` stage into `<series>/.tmp-*`. That breaks northstar §3: "temp-stage outside the scan surface; no dotfiles or residue".
- A crash, or any thrown fs or fsync error, leaves `.tmp-…-stage/artifact.cbz` or `.tmp-…-<file>.cbz` in the series folder. Nothing removes it, because `sweepLeftovers` is unused in `server/src`.
- fmd-web's own walker skips dotfiles. Whether Komga or Kavita do is outside this repo: UNCONFIRMED for the scanners, but the residue is real.

**F6 — REAL BUG (contradicts docs): rescan rule 2 guesses by basename.** Config: `MC_f6`; violates NoWrongRelink.
- *Scenario:* the operator deletes `Naruto/0001 Chapter 1.cbz`, and any other folder holds an unclaimed file of the same name (an operator file, or an F4 orphan).
- *Effect:* rescan re-points Naruto's row at that file (`reconcile.ts:155-171`). The relink is listed in the rescan report, but the ledger now cites another series' file. That file's folder then counts as Naruto's module in `distinctModuleIdsUnderPath` (claims are counted by path).
- *Why it is a guess:* chapter names from the default template repeat across series. Northstar says "ambiguity → orphan+missing pair, never a guess; the ledger is not rewritten to match the disk". The code calls a unique basename "confident".

**F7 — REAL BUG (minor): an operator file at the target name is replaced without a check.** Config: `MC_f7`.
- The commit rename overwrites whatever sits at `<folder>/<file>`, including an operator's own file. `replaced: true` is returned, but no caller uses it.
- This happens in practice on re-download, or when the operator placed a better scan under the template name. It contradicts "nothing auto-deletes user files".

**F8 — REAL BUG: the migration is not crash-safe.** Configs: `MC_mig_f8` (MigNoLostFile), `MC_mig_f8b` (MigSeriesFilesOneFolder).
- *Cause:* renames happen per row, but the ledger persist is one transaction after the loop (`migrate.ts:147` vs `:170`).
- *Scenario:* the process crashes after `A/Naruto/ch1 → Naruto/ch1`. On the next boot the row is still old-layout and its source is missing. `Naruto/` now exists with no new-layout claimant, so it counts as an unattributed claim (`:129-131`). The row is re-pointed to `Naruto [A]/ch1`, a path with no file, while the real file is an orphan in `Naruto/`. Later rows of A move to `Naruto [A]/`, splitting the series.

**F9 — REAL BUG (minor): the migration prune deletes empty operator folders.** Config: `MC_mig_f9`.
- `pruneEmptyDirs(root)` (`migrate.ts:191`) removes every empty directory under the root, at any depth, whenever any row moved. That includes an operator's empty "To Read Later/" and an empty unattributed clean folder.

**F10 / F10b — REAL BUG: a migration retry recomputes the series folder; running twice is not the same as running once.** Configs: `MC_mig_f10` (MigSeriesOneFolder), `MC_mig_f10b` (MigIdempotent).
- *Cause:* rows left in the old layout (collision or failure) are recomputed on the next boot from a claim map keyed by folder → module. Nothing records which folder this module's series already got.
- *Scenario:* A's ch1 went to `Naruto [A]` because of an empty unattributed `Naruto/`, which F9 then pruned. On the next boot, ch2 gets the clean `Naruto`.
- F10b is the same mechanism with no failure at all: a stray file causes a collision, then a re-run.

The faithful model found no MODEL ARTIFACT counterexamples: every trace above maps to code and was reproduced offline. Two early artifacts were caught during development and fixed in the model, not counted as findings:
- An operator folder that was later removed still counted as "unattributed".
- In the first draft of the FIX journal, the claim was registered at rename time instead of plan time.

UNCONFIRMED (outside the model's code scope):
- Whether Komga/Kavita index dotfiles (F5's visible impact).
- A cancel landing after the download finishes: `deps.active.unregister` (`lane:801`) means cancel no longer stops the pack and finalize, so a "cancelled" job can still finalize. Nothing here breaks a layout property, but the job queue's handling of a done outcome on a cancelled row was not checked.

## Coverage matrix

Columns: the modelled action, the properties it exercises, and the result.

| Failure mode / path | Modelled as | Properties exercised | Result |
|---|---|---|---|
| Happy path, parallel chapters of one series | Download/Resolve/FStage/FCommit/FRecord, Slots=2 | all + AllDone | holds; witness 11 states |
| Happy: duplicate title from a 2nd site | j1+j3 | UniqueFolder, FirstWriterClean | sequential: holds (witness 11). Concurrent: **F1** |
| Same title from the same module / sanitizes equal | j4 (s3 "T2"→X) | UniqueFolder | **F2** |
| Crash/SIGTERM at every boundary (dl, packed, staged, committed) + restart | `Crash` (queue retry) | FolderStable, NoResidue, FirstWriterClean | **F4, F5**; favorites: holds; witness 7 |
| Crash during migration (between decide/mkdir/rename/persist) | `LayoutMigration!Crash` | MigNoLostFile, MigSeriesFilesOneFolder | **F8**; FIXED holds |
| Network timeout/reset/DNS/4xx/429/5xx/anti-bot/truncated body | `NetRetry`, `NetFail` (before resolve, lane:800-824) | EventuallyQuiet, all safety | holds (no library effect) |
| Slow / never-responding peer | stutter (no fairness on env); watchdog → NetFail | liveness only under finite failures | N/A for safety |
| Disk full / EACCES / EIO / fsync failure in stage | `FStageFail` (nodir / residue variants) | NoResidue, FolderStable | **F4, F5** |
| Pack failure after resolve (ENOSPC in work dir, undecodable image) | `PackFail` | UniqueFolder | **F3** |
| Rename failure / target dir vanished (ENOENT) | `FCommitFail` (forced when the dir or stage is gone) | NoResidue, EventuallyQuiet | **F5**; liveness holds |
| DB write failure (SQLITE_FULL/IOERR/BUSY) | `FRecordFail` | FolderStable, LedgerNoLoss | **F4** |
| Corrupt / zero-byte artifact | N/A here: finalize copies whatever the packer returns. Content validity belongs to the packer/validator model (A3). | — | N/A |
| Operator deletes a file | `OpRmFile` | NoWrongRelink, missing reported | witness 8; **F6** |
| Operator moves a file | `OpMvFile` | NoWrongRelink (correct relink) | witness 9; holds |
| Operator creates an unattributed clean folder | `OpMkdir` | UnattributedRespected, FirstWriterClean | holds; witness 6 |
| Operator drops their own file (same name) | `OpDropUser` | NoUserOverwrite, NoWrongRelink | **F7, F6** |
| Operator removes a whole series folder mid-finalize | `OpRmTree` (any interleaving, incl. inside sync) | FCommitFail path, EventuallyQuiet | holds |
| Operator deletes old files between boots | `OpBetween`, nondeterministic Init | Mig* | holds (repointed) |
| Operator's empty folders under root | Init `userDir` | MigNoUserDirPrune | **F9** |
| User unfavorites / deletes the favorite | `OpUnfav` | FolderStable | holds (own rows heal) |
| Site renames the manga after the first finalize | `TitleChange` | FolderStable | holds (favorite + provenance rows); witness 7. Legacy rows without provenance: not modelled (A6) |
| Re-trigger: retry a failed job / re-download a done one | `Retrigger` | FolderStable, LedgerNoLoss | **F4** (after failures); otherwise holds |
| Duplicate job for the same chapter, concurrent | j1+j5 | UniqueFolder, LedgerNoLoss | holds |
| Rescan concurrent with finalize | `Rescan` (atomic sync walk, guarded by `inSync`) | NoWrongRelink, ReconcileNoDiskWrite | holds; it can only land in the pack-await window |
| Concurrent API calls (two rescans) | `Rescan` ×MaxRescan | same | holds (sync, atomic) |
| Migration run twice | `Restart` | MigIdempotent | **F10b** (with stray/prune); FIXED holds |
| Migration collision (stray at target) | Init stray | MigStrayUntouched | holds; witness 6 |
| Slot cap (`parallelChapters`) | `Slots` | AllDone | holds |
| Retry budget / backoff exhaustion | `NetFail` terminal, failed jobs | EventuallyQuiet | holds |
| Rate limit / host pacer | before resolve (`lane:754`) | — | N/A: no library state |
| Settings change (format/template → new filename; saveTo) | N/A: a new name is a new path; saveTo derives no folder (A6) | — | N/A |
| Cancel / pause / resume | cancel during dl = NetFail; after dl it does not stop finalize | — | UNCONFIRMED (see above) |
| Power loss after a rename (no dir fsync) | A7: renames are durable once returned | — | not modelled |
| Module id equal to a title (old `<module>/` dir looks like a clean folder) | B4 | — | not modelled (edge case) |
