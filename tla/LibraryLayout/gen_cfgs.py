#!/usr/bin/env python3
"""Generates the MC_*.cfg files for LibraryLayout.tla (single source of truth
for the constant sets). Run: python3 gen_cfgs.py"""

BASE = dict(
    ActiveJobs='{"j1"}', FavSet='{}', Slots=1,
    MaxCrash=0, MaxNet=0, MaxStoreFail=0, MaxRetrigger=0, MaxOp=0, MaxRescan=0,
    AllowTitleChange='FALSE', OpKinds='{}',
    FIX_CLAIM='FALSE', FIX_STAGE_OUTSIDE='FALSE', FIX_NO_NAME_RELINK='FALSE',
    FIX_NO_REPLACE_UNTRACKED='FALSE',
    MUT_DIRECT_WRITE='FALSE', MUT_NO_CLAIMANT_CHECK='FALSE', MUT_NO_PERSISTED_LOOKUP='FALSE',
    MUT_IGNORE_DISKCLAIM='FALSE', MUT_RESCAN_DELETE='FALSE', MUT_RESCAN_GUESS='FALSE',
)
FIXED = dict(FIX_CLAIM='TRUE', FIX_STAGE_OUTSIDE='TRUE', FIX_NO_NAME_RELINK='TRUE',
             FIX_NO_REPLACE_UNTRACKED='TRUE')
ALL_OPS = '{"rmfile","mvfile","dropuser","mkdir","rmtree","unfav"}'
ALL_INV = ['UniqueFolder', 'FirstWriterClean', 'FolderStable', 'NoPartialAtFinal',
           'ScanSurfaceClean', 'NoResidueAfterRecovery', 'NoWrongRelink', 'LedgerNoLoss',
           'NoClobberOther', 'NoUserOverwrite', 'UnattributedRespected', 'ReconcileNoDiskWrite']
PASS_INV = [i for i in ALL_INV if i != 'ScanSurfaceClean']

CFGS = {
    # ---- faithful: findings (each MUST be violated) ----
    'MC_f1_race_crossmodule': (dict(ActiveJobs='{"j1","j3"}', Slots=2), ['UniqueFolder'], []),
    'MC_f1b_race_clobber': (dict(ActiveJobs='{"j1","j3"}', Slots=2), ['NoClobberOther'], []),
    'MC_f1c_race_ledgerloss': (dict(ActiveJobs='{"j1","j3"}', Slots=2), ['LedgerNoLoss'], []),
    'MC_f2_samemodule_sametitle': (dict(ActiveJobs='{"j1","j4"}'), ['UniqueFolder'], []),
    'MC_f3_favclaim_invisible': (dict(ActiveJobs='{"j1","j3"}', FavSet='{"s1","s2"}', MaxStoreFail=1,
                                      MaxRetrigger=1), ['UniqueFolder'], []),
    'MC_f4_selfclaim_crash': (dict(ActiveJobs='{"j1","j2"}', MaxCrash=1), ['FolderStable'], []),
    'MC_f4b_selfclaim_firstwriter': (dict(ActiveJobs='{"j1","j2"}', MaxStoreFail=1, MaxRetrigger=1),
                                     ['FirstWriterClean'], []),
    'MC_f5_residue_crash': (dict(MaxCrash=1), ['NoResidueAfterRecovery'], []),
    'MC_f5b_dotfiles_in_tree': (dict(), ['ScanSurfaceClean'], []),
    'MC_f6_filename_relink': (dict(MaxOp=3, MaxRescan=1, OpKinds='{"rmfile","dropuser","mkdir"}'),
                              ['NoWrongRelink'], []),
    'MC_f7_user_overwrite': (dict(MaxOp=1, OpKinds='{"dropuser"}'), ['NoUserOverwrite'], []),
    # ---- faithful: properties that HOLD under the code as written ----
    'MC_faithful_holds': (dict(ActiveJobs='{"j1","j2"}', FavSet='{"s1"}', MaxCrash=1, MaxNet=1,
                               MaxStoreFail=1, MaxRetrigger=1, MaxOp=1, MaxRescan=1,
                               AllowTitleChange='TRUE', OpKinds=ALL_OPS),
                          ['NoPartialAtFinal', 'ReconcileNoDiskWrite', 'UnattributedRespected',
                           'NoClobberOther'], ['EventuallyQuiet']),
    'MC_faithful_title_change': (dict(ActiveJobs='{"j1","j2"}', FavSet='{"s1"}', MaxOp=1,
                                      OpKinds='{"unfav","rmtree"}', AllowTitleChange='TRUE', MaxRescan=1),
                                 ['FolderStable', 'UniqueFolder', 'FirstWriterClean'], []),
    'MC_faithful_happy': (dict(ActiveJobs='{"j1","j2","j3"}', Slots=2), [], ['AllDone']),
    'MC_faithful_dup_job': (dict(ActiveJobs='{"j1","j5"}', FavSet='{"s1"}', Slots=2, MaxCrash=1, MaxRetrigger=1),
                            ['UniqueFolder', 'NoClobberOther', 'LedgerNoLoss', 'FolderStable', 'NoPartialAtFinal'],
                            ['EventuallyQuiet']),
    # ---- witnesses (faithful; each MUST be violated) ----
    'MC_witness_happy': (dict(ActiveJobs='{"j1","j2"}', Slots=2), ['NotHappyDone'], []),
    'MC_witness_dup_suffixed': (dict(ActiveJobs='{"j1","j3"}', FavSet='{"s1","s2"}'), ['NotDupSuffixed'], []),
    'MC_witness_title_stable': (dict(ActiveJobs='{"j1","j2"}', AllowTitleChange='TRUE'), ['NotTitleStable'], []),
    'MC_witness_crash_recovered': (dict(ActiveJobs='{"j1"}', FavSet='{"s1"}', MaxCrash=1), ['NotRecoveredAfterCrash'], []),
    'MC_witness_correct_relink': (dict(ActiveJobs='{"j1","j2"}', MaxOp=2, MaxRescan=1,
                                       OpKinds='{"mvfile","mkdir"}'), ['NotCorrectRelink'], []),
    'MC_witness_missing_reported': (dict(MaxOp=1, MaxRescan=1, OpKinds='{"rmfile"}'), ['NotMissingReported'], []),
    'MC_witness_unattrib_suffixed': (dict(MaxOp=1, OpKinds='{"mkdir"}'), ['NotUnattribSuffixed'], []),
    # ---- fixed protocol: everything holds ----
    'MC_fixed_concurrency': (dict(FIXED, ActiveJobs='{"j1","j3","j4"}', FavSet='{"s1"}', Slots=3,
                                  MaxCrash=1, MaxStoreFail=1, MaxRetrigger=1, AllowTitleChange='TRUE'),
                             PASS_INV + ['ScanSurfaceClean'], ['EventuallyQuiet']),
    'MC_fixed_operator': (dict(FIXED, ActiveJobs='{"j1","j3"}', Slots=2, MaxCrash=1, MaxOp=2,
                               MaxRescan=1, OpKinds=ALL_OPS),
                          PASS_INV + ['ScanSurfaceClean'], ['EventuallyQuiet']),
    'MC_fixed_failures': (dict(FIXED, ActiveJobs='{"j1","j3"}', Slots=2, MaxNet=2, MaxStoreFail=2,
                               MaxCrash=1, MaxRetrigger=2), PASS_INV + ['ScanSurfaceClean'], ['EventuallyQuiet']),
    'MC_fixed_happy': (dict(FIXED, ActiveJobs='{"j1","j2","j3","j4"}', Slots=2), PASS_INV, ['AllDone']),
    # ---- mutants on the fixed protocol (each MUST be violated) ----
    'MC_mutant_direct_write': (dict(FIXED, MUT_DIRECT_WRITE='TRUE', MaxCrash=1), ['NoPartialAtFinal'], []),
    'MC_mutant_no_claimant_check': (dict(FIXED, MUT_NO_CLAIMANT_CHECK='TRUE', FIX_NO_REPLACE_UNTRACKED='FALSE', ActiveJobs='{"j1","j3"}'),
                                    ['UniqueFolder'], []),
    'MC_mutant_no_persisted_lookup': (dict(FIXED, MUT_NO_PERSISTED_LOOKUP='TRUE', ActiveJobs='{"j1","j2"}',
                                           AllowTitleChange='TRUE'), ['FolderStable'], []),
    'MC_mutant_ignore_diskclaim': (dict(FIXED, MUT_IGNORE_DISKCLAIM='TRUE', MaxOp=1, OpKinds='{"mkdir"}'),
                                   ['UnattributedRespected'], []),
    'MC_mutant_rescan_delete': (dict(FIXED, MUT_RESCAN_DELETE='TRUE', MaxOp=1, MaxRescan=1,
                                     OpKinds='{"dropuser"}'), ['ReconcileNoDiskWrite'], []),
    'MC_mutant_rescan_guess': (dict(FIXED, MUT_RESCAN_GUESS='TRUE', MaxOp=3, MaxRescan=1,
                                    OpKinds='{"rmfile","dropuser","mkdir"}'), ['NoWrongRelink'], []),
    'MC_mutant_stage_inside': (dict(FIXED, FIX_STAGE_OUTSIDE='FALSE', MaxCrash=1), ['NoResidueAfterRecovery'], []),
    'MC_mutant_replace_untracked': (dict(FIXED, FIX_NO_REPLACE_UNTRACKED='FALSE', MaxOp=1,
                                         OpKinds='{"dropuser"}'), ['NoUserOverwrite'], []),
}

MIG_BASE = dict(MaxCrash=0, MaxBoots=2, MaxFail=0, MaxOpBetween=0, FIX_MIG_JOURNAL='FALSE',
                FIX_PRUNE_OWN_ONLY='FALSE', MUT_NO_COLLISION_CHECK='FALSE', MUT_NO_CLAIM_SEED='FALSE')
MIG_FIX = dict(FIX_MIG_JOURNAL='TRUE', FIX_PRUNE_OWN_ONLY='TRUE')
MIG_ALL = ['MigNoLostFile', 'MigSeriesOneFolder', 'MigSeriesFilesOneFolder', 'MigUnique', 'MigFirstWriterClean', 'MigIdempotent',
           'MigNoUserDirPrune', 'MigStrayUntouched']
MIG = {
    # faithful
    'MC_mig_f8_crash_split': (dict(MaxCrash=1, MaxBoots=3), ['MigNoLostFile'], []),
    'MC_mig_f8b_crash_series_split': (dict(MaxCrash=1, MaxBoots=3), ['MigSeriesFilesOneFolder'], []),
    'MC_mig_f10_retry_recomputes': (dict(MaxBoots=3, MaxFail=1), ['MigSeriesOneFolder'], []),
    'MC_mig_f9_prune_userdir': (dict(), ['MigNoUserDirPrune'], []),
    'MC_mig_f10b_idempotence': (dict(MaxBoots=3, MaxFail=1, MaxOpBetween=1),
                                ['MigUnique', 'MigFirstWriterClean', 'MigIdempotent', 'MigStrayUntouched'],
                                ['MigTerminates']),
    'MC_mig_witness_migrated': (dict(), ['NotMigrated'], []),
    'MC_mig_witness_collision_left': (dict(), ['NotCollisionLeft'], []),
    # fixed
    'MC_mig_fixed': (dict(MIG_FIX, MaxCrash=2, MaxBoots=4, MaxFail=1, MaxOpBetween=1), MIG_ALL, ['MigTerminates']),
    'MC_mig_witness_crash_recovered': (dict(MIG_FIX, MaxCrash=1, MaxBoots=3), ['NotCrashRecovered'], []),
    # mutants on fixed
    'MC_mig_mutant_no_collision_check': (dict(MIG_FIX, MUT_NO_COLLISION_CHECK='TRUE'), ['MigStrayUntouched'], []),
    'MC_mig_mutant_no_claim_seed': (dict(MIG_FIX, MaxCrash=1, MaxBoots=3, MUT_NO_CLAIM_SEED='TRUE'),
                                    ['MigUnique', 'MigNoLostFile', 'MigSeriesOneFolder', 'MigFirstWriterClean'], []),
}


def render(consts, invs, props, base=BASE):
    c = dict(base)
    c.update(consts)
    out = ['SPECIFICATION Spec', 'CONSTANTS']
    for k, v in c.items():
        out.append(f'  {k} = {v}')
    for i in invs:
        out.append(f'INVARIANT {i}')
    for p in props:
        out.append(f'PROPERTY {p}')
    out.append('CHECK_DEADLOCK FALSE')
    return '\n'.join(out) + '\n'


if __name__ == '__main__':
    for name, (consts, invs, props) in CFGS.items():
        with open(f'{name}.cfg', 'w') as fh:
            fh.write(render(consts, invs, props))
    for name, (consts, invs, props) in MIG.items():
        with open(f'{name}.cfg', 'w') as fh:
            fh.write(render(consts, invs, props, MIG_BASE))
    print(len(CFGS) + len(MIG), 'configs written')
