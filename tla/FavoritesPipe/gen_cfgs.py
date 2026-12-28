#!/usr/bin/env python3
"""Generates every MC_*.cfg for FavoritesPipe from one faithful base.

Run:  python3 gen_cfgs.py      (rewrites MC_*.cfg in this directory)
Each entry: name -> (overrides, invariants, properties). The base is the
FAITHFUL code (every Fix*/Mut* flag FALSE, every failure budget 0).
"""
import os

BASE = dict(
    NFavs=1, NLinks=1,
    MaxConc=1, LaneSlots=1, MaxAttempts=2,
    InitFavs='{"f1"}', InitSite='{"c1"}',
    AutoChoices='{FALSE}', IntervalChoices='{TRUE}', StartupChoices='{TRUE}',
    B_Crash=0, B_Hard=0, B_Net=0, B_Partial=0, B_Site=0, B_Rename=0, B_User=0,
    B_Manual=0, B_Batch=0, B_Settings=0, B_Inbox=0, B_Purge=0, B_JobOps=0, B_Dl=0,
    AllowMissing='FALSE', AssumeRestartSlow='TRUE',
    FixStartAfterBoot='FALSE', FixPoke='FALSE', FixSingleFlight='FALSE',
    FixFreshRow='FALSE', FixAnnounce='FALSE', FixLaneBootGate='FALSE',
    FixFinalizeIdem='FALSE', FixReAddSeed='FALSE', FixAtomicEnqueue='FALSE',
    MutPacerCap2='FALSE', MutNoSlotCap='FALSE', MutDiffByLabel='FALSE',
    MutInboxNoIgnore='FALSE', MutNoDualWrite='FALSE',
)

ALLFIX = dict(FixStartAfterBoot='TRUE', FixPoke='TRUE', FixSingleFlight='TRUE',
              FixFreshRow='TRUE', FixAnnounce='TRUE', FixLaneBootGate='TRUE',
              FixFinalizeIdem='TRUE', FixReAddSeed='TRUE', FixAtomicEnqueue='TRUE')

TWO = dict(NFavs=2, InitFavs='{"f1", "f2"}')
TWOLINKS = dict(NLinks=2)
AUTO = dict(AutoChoices='{TRUE}')

SAFETY_ALL = ['TypeOK', 'SlotCap', 'SingleFlight', 'NoDupInbox', 'NoDupEngineJob',
              'NoReDownload', 'NoResurrect', 'NoLostUserUpdate', 'PacedSpacing',
              'FirstSweepNotWasted', 'NoPreBootJobFail', 'NoStrandedFavorite']

def m(*ds, **kw):
    out = {}
    for d in ds:
        out.update(d)
    out.update(kw)
    return out

CFGS = {
    # ---------------- scheduler liveness: faithful vs fixed ----------------
    'live_faithful': (m(TWO, StartupChoices='{TRUE, FALSE}', B_Crash=1, B_Net=1),
                      ['TypeOK'], ['L_Checked', 'L_Digest']),
    'live_faithful_startup': (m(TWO, B_Crash=1, B_Net=1),
                              ['TypeOK', 'SlotCap', 'PacedSpacing'], ['L_Checked', 'L_Digest']),
    'live_orphan_faithful': (m(NFavs=1, InitFavs='{}', B_User=1),
                             ['TypeOK'], ['L_Checked']),
    'live_fixed_nopoke': (m(NFavs=1, InitFavs='{}', B_User=1,
                            StartupChoices='{TRUE, FALSE}', FixStartAfterBoot='TRUE'),
                          ['TypeOK'], ['L_Checked']),
    'live_fixed': (m(TWO, InitFavs='{"f1"}', StartupChoices='{TRUE, FALSE}', B_Crash=1,
                     B_Net=1, B_User=2, B_Settings=1, FixStartAfterBoot='TRUE', FixPoke='TRUE'),
                   ['TypeOK', 'FirstSweepNotWasted', 'NoStrandedFavorite', 'SlotCap'],
                   ['L_Checked', 'L_Digest']),
    'live_fixed_1fav': (m(NFavs=1, InitFavs='{}', StartupChoices='{TRUE, FALSE}',
                          B_Crash=1, B_Net=1, B_User=3, B_Settings=2,
                          FixStartAfterBoot='TRUE', FixPoke='TRUE'),
                        ['TypeOK', 'FirstSweepNotWasted', 'NoStrandedFavorite'],
                        ['L_Checked', 'L_Digest']),
    # ---------------- happy-path liveness (pipeline end to end) ------------
    'happy_live': (m(AUTO, TWOLINKS, B_Site=1),
                   ['TypeOK', 'SlotCap', 'PacedSpacing', 'NoDupInbox', 'NoDupEngineJob',
                    'NoReDownload'],
                   ['L_Checked', 'L_Digest', 'L_Inboxed', 'L_Delivered']),
    'live_delivered_faithful': (m(AUTO, B_Crash=1), ['TypeOK'], ['L_Delivered']),
    'live_delivered_fixed': (m(AUTO, TWOLINKS, ALLFIX, B_Crash=1, B_Site=1, B_Net=1),
                             ['TypeOK', 'NoPreBootJobFail', 'NoReDownload'],
                             ['L_Delivered', 'L_Inboxed', 'L_Checked']),
    # ---------------- faithful safety: one finding per config -------------
    'boot_faithful': (m(), ['FirstSweepNotWasted'], []),
    'strand_faithful': (m(InitFavs='{}', B_User=1), ['NoStrandedFavorite'], []),
    'strand_disable_faithful': (m(B_User=2), ['NoStrandedFavorite'], []),
    'race_singleflight': (m(B_Manual=1), ['SingleFlight'], []),
    'race_dupjob': (m(AUTO, B_Manual=1), ['NoDupEngineJob'], []),
    'race_dupjob_batch': (m(AUTO, B_Batch=1), ['NoDupEngineJob'], []),
    'race_redownload': (m(AUTO, B_Manual=1), ['NoReDownload'], []),
    'race_lostupdate': (m(B_User=1), ['NoLostUserUpdate'], []),
    'race_resurrect': (m(B_User=1), ['NoResurrect'], []),
    'race_missing_resurrect': (m(B_User=1, B_Manual=1, AllowMissing='TRUE', IntervalChoices='{FALSE}'),
                               ['NoResurrect'], []),
    'inbox_purge': (m(B_Inbox=1, B_Purge=1), ['NoDupInbox'], []),
    'readd_redownload': (m(AUTO, B_User=2), ['NoReDownload'], []),
    'crash_finalize': (m(AUTO, B_Crash=1), ['NoReDownload'], []),
    'crash_preboot_job': (m(AUTO, B_Crash=1), ['NoPreBootJobFail'], []),
    'hardcrash_enqueue': (m(AUTO, B_Hard=1), ['NoDupEngineJob'], []),
    'partial_race': (m(AUTO, TWOLINKS, InitSite='{"c1"}', B_Manual=1, B_Partial=1, B_Site=1),
                     ['NoReDownload'], []),
    # faithful properties that HOLD under every failure mode
    'faithful_holds': (m(TWO, AUTO, MaxConc=1, B_Net=1, B_Manual=1),
                       ['TypeOK', 'SlotCap', 'PacedSpacing'], []),
    'faithful_holds_rename': (m(AUTO, TWOLINKS, B_Rename=2, B_Site=1, B_Net=1, B_Partial=1),
                              ['TypeOK', 'NoDupEngineJob', 'NoReDownload', 'NoDupInbox',
                               'SlotCap', 'PacedSpacing'], []),
    # ---------------- all fixes: every safety property holds ---------------
    'fixed_safety_combo': (m(AUTO, ALLFIX, AutoChoices='{TRUE, FALSE}', B_Crash=1, B_Net=1,
                             B_User=1, B_Manual=1, B_Inbox=1, B_Purge=1, AllowMissing='TRUE'),
                           SAFETY_ALL, []),
    # ---------------- mutants (each MUST be violated) ----------------------
    'mutant_pacer': (m(TWO, ALLFIX, MaxConc=2, MutPacerCap2='TRUE'), ['PacedSpacing'], []),
    'mutant_slotcap': (m(TWO, ALLFIX, MutNoSlotCap='TRUE'), ['SlotCap'], []),
    'mutant_label': (m(AUTO, ALLFIX, B_Rename=1, MutDiffByLabel='TRUE'), ['NoDupEngineJob'], []),
    'control_inbox': (m(), ['NoDupInbox'], []),
    'mutant_inbox_x': (m(MutInboxNoIgnore='TRUE'), ['NoDupInbox'], []),
    'mutant_nodual': (m(AUTO, ALLFIX, MutNoDualWrite='TRUE'), ['NoDupEngineJob'], []),
    'mutant_restartfast': (m(AUTO, ALLFIX, B_Crash=1, B_Manual=1, AssumeRestartSlow='FALSE'),
                           ['PacedSpacing'], []),
    'mutant_singleflight_off': (m(AUTO, ALLFIX, FixSingleFlight='FALSE', FixFreshRow='FALSE',
                                  B_Manual=1), ['NoDupEngineJob'], []),
    # ---------------- reachability witnesses (each MUST be violated) -------
    'witness_inboxed': (m(), ['W_Inboxed'], []),
    'witness_downloaded': (m(AUTO, TWOLINKS, B_Site=1), ['W_Downloaded'], []),
    'witness_parallel': (m(TWO, MaxConc=2), ['W_Parallel'], []),
    'witness_bothchecked': (m(TWO), ['W_BothChecked'], []),
    'witness_digest': (m(), [], ['W_Digest']),
    'witness_recovery': (m(B_Net=1), [], ['W_Recovery']),
    'witness_restartok': (m(B_Crash=1), [], ['W_RestartOk']),
    'witness_renamenoop': (m(AUTO, B_Rename=1), [], ['W_RenameNoop']),
    'witness_batchdone': (m(B_Batch=1), [], ['W_BatchDone']),
    'witness_purged': (m(B_Inbox=1, B_Purge=1), [], ['W_Purged']),
    'witness_retrydone': (m(AUTO, B_Dl=1), [], ['W_RetryDone']),
    'witness_fixed_downloaded': (m(AUTO, TWOLINKS, ALLFIX, B_Site=1, StartupChoices='{FALSE}'),
                                 ['W_Downloaded'], []),
}

# every faithful FINDING config gets an all-fixes counterpart checking ALL safety invariants
FINDINGS = ['boot_faithful', 'strand_faithful', 'strand_disable_faithful', 'race_singleflight',
            'race_dupjob', 'race_dupjob_batch', 'race_redownload', 'race_lostupdate',
            'race_resurrect', 'race_missing_resurrect', 'inbox_purge', 'readd_redownload',
            'crash_finalize', 'crash_preboot_job', 'hardcrash_enqueue', 'partial_race']
for _n in FINDINGS:
    _o, _i, _p = CFGS[_n]
    CFGS['fix_' + _n.replace('_faithful', '')] = (m(_o, ALLFIX), SAFETY_ALL, [])

def render(name, over, invs, props):
    c = dict(BASE)
    c.update(over)
    lines = [f'\\* generated by gen_cfgs.py -- {name}', 'SPECIFICATION Spec', 'CONSTANTS']
    for k, v in c.items():
        lines.append(f'  {k} = {v}')
    lines.append('CONSTRAINT JobBound')
    for i in invs:
        lines.append(f'INVARIANT {i}')
    for p in props:
        lines.append(f'PROPERTY {p}')
    lines.append('CHECK_DEADLOCK FALSE')
    return '\n'.join(lines) + '\n'

if __name__ == '__main__':
    here = os.path.dirname(os.path.abspath(__file__))
    for f in os.listdir(here):
        if f.startswith('MC_') and f.endswith('.cfg'):
            os.remove(os.path.join(here, f))
    for name, (over, invs, props) in CFGS.items():
        with open(os.path.join(here, f'MC_{name}.cfg'), 'w') as fh:
            fh.write(render(name, over, invs, props))
    print(f'{len(CFGS)} configs written')
