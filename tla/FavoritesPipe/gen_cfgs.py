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
    AllowMissing='FALSE', AssumeRestartSlow='TRUE', AssumeSweepFits='FALSE',
    FixStartAfterBoot='FALSE', FixPoke='FALSE', FixSingleFlight='FALSE',
    FixFreshRow='FALSE', FixAnnounce='FALSE', FixLaneBootGate='FALSE',
    FixFinalizeIdem='FALSE', FixReAddSeed='FALSE', FixAtomicEnqueue='FALSE',
    FixLiveJobGuard='FALSE', FixUpgradeSeed='FALSE', InitUpgraded='FALSE',
    FixSweepRound='FALSE', FixSeedCount='FALSE', FixSeedSet='FALSE', SeedStreak=3, AssumeAppendOrder='FALSE', ListNewestFirst='FALSE',
    MutPacerCap2='FALSE', MutNoSlotCap='FALSE', MutDiffByLabel='FALSE',
    MutInboxNoIgnore='FALSE', MutNoDualWrite='FALSE', MutSeedAgreeOnly='FALSE', MutSeedByPosition='FALSE',
)

# PRE39 = the fixes as shipped on main a276160 (stories 02, 03, 16, 12, 34;
# reconciled by story 31 phase 1, README §10.1): F9, F13 and F17 open.
PRE39 = dict(FixStartAfterBoot='TRUE', FixPoke='TRUE', FixSingleFlight='TRUE',
             FixFreshRow='TRUE', FixAnnounce='TRUE', FixLaneBootGate='TRUE',
             FixFinalizeIdem='FALSE', FixReAddSeed='TRUE', FixAtomicEnqueue='FALSE',
             FixLiveJobGuard='TRUE', FixUpgradeSeed='TRUE')
# ALLFIX = the fixes AS SHIPPED on current main (fad175f; story 31 phase 2,
# README §11): PRE39 plus story 39 / PR #20 — FixFinalizeIdem (F9, the
# re-claim isFinished check), FixSweepRound (F13) and FixSeedCount (F17).
# Still not shipped: FixAtomicEnqueue (the enqueue loop and the dual-write
# are separate statements; F11 is covered by FixLiveJobGuard instead).
ALLFIX = dict(PRE39, FixFinalizeIdem='TRUE', FixSweepRound='TRUE', FixSeedCount='TRUE')
# ALL48 = ALLFIX plus story 48's FixSeedSet (F18: the upgrade seed by chapter
# identity, engine.ts runCheck). SeedStreak=3 is the code's
# KNOWN_SEED_MAX_CHECKS. Used by the story-48 configs only, so every
# earlier config (and its SUMMARY line) stays the phase-2 result.
ALL48 = dict(ALLFIX, FixSeedSet='TRUE')
# the shipped fixes without the queue guard (story 12): shows which mutants
# the guard masks
NOGUARD = dict(ALLFIX, FixLiveJobGuard='FALSE')

TWO = dict(NFavs=2, InitFavs='{"f1", "f2"}')
TWOLINKS = dict(NLinks=2)
AUTO = dict(AutoChoices='{TRUE}')

SAFETY_ALL = ['TypeOK', 'SlotCap', 'SingleFlightDetect', 'NoDupInbox', 'NoDupEngineJob',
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
                              ['TypeOK', 'SlotCap', 'PacedSpacing'], ['L_Checked']),
    'live_faithful_startup_digest': (m(TWO, B_Crash=1, B_Net=1, AssumeSweepFits='TRUE'),
                                     ['TypeOK'], ['L_Digest']),
    'live_orphan_faithful': (m(NFavs=1, InitFavs='{}', B_User=1),
                             ['TypeOK'], ['L_Checked']),
    'live_fixed_nopoke': (m(NFavs=1, InitFavs='{}', B_User=1,
                            StartupChoices='{TRUE, FALSE}', FixStartAfterBoot='TRUE'),
                          ['TypeOK'], ['L_Checked']),
    'live_fixed': (m(TWO, ALLFIX, InitFavs='{"f1"}', StartupChoices='{TRUE, FALSE}', B_Crash=1,
                     B_Net=1, B_User=2, B_Settings=1),
                   ['TypeOK', 'FirstSweepNotWasted', 'NoStrandedFavorite', 'SlotCap'],
                   ['L_Checked']),
    'live_fixed_digest': (m(TWO, ALLFIX, InitFavs='{"f1"}', StartupChoices='{TRUE, FALSE}', B_Crash=1,
                            B_Net=1, B_User=2, B_Settings=1, AssumeSweepFits='TRUE'),
                          ['TypeOK'], ['L_Digest']),
    # F13 (fixed by story 39): no sweep-fits assumption, the sweep outlasts
    # the interval; the round-wrap rule still emits the digest
    'live_digest_overload': (m(TWO, ALLFIX), ['TypeOK'], ['L_Digest']),
    'live_digest_overload_env': (m(TWO, ALLFIX, InitFavs='{"f1"}', StartupChoices='{TRUE, FALSE}',
                                   B_Crash=1, B_Net=1, B_User=1, B_Settings=1),
                                 ['TypeOK'], ['L_Digest']),
    'live_fixed_1fav': (m(ALLFIX, NFavs=1, InitFavs='{}', StartupChoices='{TRUE, FALSE}',
                          B_Crash=1, B_Net=1, B_User=3, B_Settings=2),
                        ['TypeOK', 'FirstSweepNotWasted', 'NoStrandedFavorite'],
                        ['L_Checked', 'L_Digest']),
    # ---------------- happy-path liveness (pipeline end to end) ------------
    'happy_live': (m(AUTO, TWOLINKS, B_Site=1),
                   ['TypeOK', 'SlotCap', 'PacedSpacing', 'NoDupInbox', 'NoDupEngineJob',
                    'NoReDownload'],
                   ['L_Checked', 'L_Digest', 'L_Inboxed', 'L_Delivered']),
    'live_delivered_faithful': (m(AUTO, B_Crash=1), ['TypeOK'], ['L_Delivered']),
    # with the F9 fix shipped, NoReDownload is checked here too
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
    # the same combo with two links, a new chapter and a hard crash (F9 at
    # the finalize window with a second job queued behind it)
    'fixed_safety_combo_dl': (m(AUTO, TWOLINKS, ALLFIX, B_Crash=1, B_Hard=1, B_Site=1, B_Net=1),
                              SAFETY_ALL, []),
    # story 34 upgrade seed: the InitFavs rows come from a pre-0.5 data dir
    # (empty known list, marked by the schema step)
    'upgrade_seed': (m(AUTO, TWOLINKS, ALLFIX, InitUpgraded='TRUE', B_Site=1, B_Crash=1, B_Net=1,
                       B_Manual=1), SAFETY_ALL + ['NoUpgradeFlood'], []),
    # F17 (fixed by story 39): one truncated listing at the seed check
    'upgrade_seed_partial': (m(AUTO, TWOLINKS, ALLFIX, InitUpgraded='TRUE', InitSite='{"c1", "c2"}',
                               B_Partial=1), ['NoUpgradeFlood'], []),
    'upgrade_seed_partial_combo': (m(AUTO, TWOLINKS, ALLFIX, InitUpgraded='TRUE', InitSite='{"c1", "c2"}',
                                     B_Partial=1, B_Crash=1, B_Net=1, B_Manual=1, AllowMissing='TRUE'),
                                   SAFETY_ALL + ['NoUpgradeFlood'], []),
    # residual bounds of the F17 fix (the bar is a count, not the link set)
    'upgrade_seed_partial2': (m(AUTO, TWOLINKS, ALLFIX, InitUpgraded='TRUE', InitSite='{"c1", "c2"}',
                                B_Partial=2), ['NoUpgradeFlood'], []),
    'upgrade_seed_partial_newch': (m(AUTO, TWOLINKS, ALLFIX, InitUpgraded='TRUE', InitSite='{"c1"}',
                                     B_Site=1, B_Partial=1), ['NoUpgradeFlood'], []),
    # story 48 (F18 fixed): the two residual configs above with FixSeedSet
    'fix48_seed_partial2': (m(AUTO, TWOLINKS, ALL48, InitUpgraded='TRUE', InitSite='{"c1", "c2"}',
                              B_Partial=2), ['NoUpgradeFlood'], []),
    # F18a's second shape: a missing check on a short listing between seeds
    'fix48_seed_partial_combo': (m(AUTO, TWOLINKS, ALL48, InitUpgraded='TRUE', InitSite='{"c1", "c2"}',
                                   B_Partial=2, B_Crash=1, B_Net=1, B_Manual=1, AllowMissing='TRUE'),
                                 SAFETY_ALL + ['NoUpgradeFlood'], []),
    'fix48_upgrade_seed': (m(AUTO, TWOLINKS, ALL48, InitUpgraded='TRUE', B_Site=1, B_Crash=1, B_Net=1,
                             B_Manual=1), SAFETY_ALL + ['NoUpgradeFlood'], []),
    # the marker always clears and new chapters still arrive (never pinned)
    'live48_upgrade_seed': (m(AUTO, TWOLINKS, ALL48, InitUpgraded='TRUE', InitSite='{"c1", "c2"}',
                              B_Partial=1, B_Site=0, B_Net=1),
                            ['TypeOK', 'NoUpgradeFlood'], ['L_SeedClears', 'L_Inboxed', 'L_Checked']),
    'live48_upgrade_newch': (m(AUTO, TWOLINKS, ALL48, InitUpgraded='TRUE', B_Site=1),
                             ['TypeOK', 'NoUpgradeFlood'], ['L_SeedClears', 'L_Inboxed', 'L_Delivered']),
    # story 48 review B1/B1': a site that keeps publishing after the first
    # seed, 3 links, 2 publications (possibly between the same two checks),
    # any publication order, both listing orders; NoLateAbsorb = no chapter
    # published after the first seed is ever seeded
    'fix48_growing': (m(AUTO, ALL48, NLinks=3, InitUpgraded='TRUE', InitSite='{"c1"}', B_Site=2),
                      ['TypeOK', 'NoUpgradeFlood', 'NoLateAbsorb'], []),
    'fix48_growing_newest': (m(AUTO, ALL48, NLinks=3, InitUpgraded='TRUE', InitSite='{"c1"}', B_Site=2,
                               ListNewestFirst='TRUE'), ['TypeOK', 'NoUpgradeFlood', 'NoLateAbsorb'], []),
    'fix48_growing_combo': (m(AUTO, ALL48, NLinks=3, InitUpgraded='TRUE', InitSite='{"c1"}', B_Site=2,
                              B_Crash=1, B_Manual=1, AllowMissing='TRUE'),
                            SAFETY_ALL + ['NoUpgradeFlood', 'NoLateAbsorb'], []),
    'live48_growing': (m(AUTO, TWOLINKS, ALL48, InitUpgraded='TRUE', InitSite='{"c1"}', B_Site=1),
                       ['TypeOK', 'NoUpgradeFlood', 'NoLateAbsorb'], ['L_Inboxed', 'L_Delivered', 'L_SeedClears']),
    # earlier revisions as mutants (MUST be violated)
    'mutant48_agree_only': (m(AUTO, TWOLINKS, ALL48, MutSeedByPosition='TRUE', MutSeedAgreeOnly='TRUE',
                              AssumeAppendOrder='TRUE', InitUpgraded='TRUE', InitSite='{"c1"}', B_Site=1),
                            ['NoLateAbsorb'], []),
    'mutant48_position_newest': (m(AUTO, TWOLINKS, ALL48, MutSeedByPosition='TRUE', AssumeAppendOrder='TRUE',
                                   ListNewestFirst='TRUE', InitUpgraded='TRUE', InitSite='{"c1"}', B_Site=1),
                                 ['NoLateAbsorb'], []),
    # residual of the order-free rule: a truncated first listing while chapters
    # are published (MUST be violated; at most the shortfall, documented)
    'residual48_growing_partial': (m(AUTO, ALL48, NLinks=3, InitUpgraded='TRUE', InitSite='{"c1", "c2"}', B_Site=1,
                                     B_Partial=1), ['NoLateAbsorb'], []),
    # story 48 residual bounds (MUST be violated; documented in README §12):
    # F18b needs TWO identically truncated listings in a row; the shrink
    # escape needs SeedStreak+1 identical truncated listings in a row
    # F18b (an old chapter dropped while a new one appeared, same count):
    # not separable by a set rule, the dropped chapter is reported once
    'residual48_newch1': (m(AUTO, TWOLINKS, ALL48, InitUpgraded='TRUE', InitSite='{"c1"}',
                            B_Site=1, B_Partial=1), ['NoUpgradeFlood'], []),
    'residual48_escape': (m(AUTO, TWOLINKS, ALL48, InitUpgraded='TRUE', InitSite='{"c1", "c2"}',
                            B_Partial=4), ['NoUpgradeFlood'], []),
    'witness48_seed_escape': (m(AUTO, TWOLINKS, ALL48, InitUpgraded='TRUE', InitSite='{"c1", "c2"}',
                                B_Partial=4), [], ['W_SeedEscape']),
    'upgrade_flood_faithful': (m(AUTO, TWOLINKS, InitUpgraded='TRUE', InitSite='{"c1", "c2"}'),
                               ['NoUpgradeFlood'], []),
    'live_upgrade_fixed': (m(AUTO, TWOLINKS, ALLFIX, InitUpgraded='TRUE', B_Crash=1, B_Site=1, B_Net=1),
                           ['TypeOK', 'NoPreBootJobFail', 'NoUpgradeFlood'],
                           ['L_Delivered', 'L_Inboxed', 'L_Checked']),
    'witness_upgrade_dl': (m(AUTO, TWOLINKS, ALLFIX, InitUpgraded='TRUE', B_Site=1), ['W_UpgradeDl'], []),
    # checkMissing is not single-flighted: it can fetch alongside a check
    'fix_missing_singleflight': (m(ALLFIX, B_Manual=1, AllowMissing='TRUE'), ['SingleFlight'], []),
    # ---------------- mutants (each MUST be violated) ----------------------
    # story 39: each fix switched back off on the shipped base
    'mutant_pre39_f9': (m(AUTO, ALLFIX, FixFinalizeIdem='FALSE', AutoChoices='{TRUE, FALSE}', B_Crash=1,
                          B_Net=1, B_User=1, B_Manual=1, B_Inbox=1, B_Purge=1, AllowMissing='TRUE'),
                        SAFETY_ALL, []),
    'mutant_pre39_f13': (m(TWO, ALLFIX, FixSweepRound='FALSE'), ['TypeOK'], ['L_Digest']),
    'mutant_pre39_f17': (m(AUTO, TWOLINKS, ALLFIX, FixSeedCount='FALSE', InitUpgraded='TRUE',
                           InitSite='{"c1", "c2"}', B_Partial=1), ['NoUpgradeFlood'], []),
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
    # the same mutants without the story-12 queue guard (and, for the label
    # mutant, without the ledger-aware diff): each guard layer on its own
    'mutant_label_noguard': (m(AUTO, NOGUARD, FixReAddSeed='FALSE', B_Rename=1, MutDiffByLabel='TRUE'),
                             ['NoDupEngineJob'], []),
    'mutant_nodual_noguard': (m(AUTO, NOGUARD, MutNoDualWrite='TRUE'), ['NoDupEngineJob'], []),
    'mutant_singleflight_off_noguard': (m(AUTO, NOGUARD, FixSingleFlight='FALSE', FixFreshRow='FALSE',
                                          B_Manual=1), ['NoDupEngineJob'], []),
    'mutant_singleflight_off_bare': (m(AUTO, NOGUARD, FixReAddSeed='FALSE', FixSingleFlight='FALSE',
                                       FixFreshRow='FALSE', B_Manual=1), ['NoDupEngineJob'], []),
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
    spec = 'SpecLane' if 'L_Delivered' in props else 'Spec'
    lines = [f'\\* generated by gen_cfgs.py -- {name}', f'SPECIFICATION {spec}', 'CONSTANTS']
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
