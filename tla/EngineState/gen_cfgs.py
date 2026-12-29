#!/usr/bin/env python3
"""Generates the MC_*.cfg files (explicit, checked in). Run once; edit here."""
BASE = dict(NI=2, NC=1, MaxStamp=5, CrashBudget=1, Exit0Budget=0, HangBudget=1,
            FailBudget=1, ExpireBudget=1, CancelBudget=1, RestartBudget=0, TotalFaults=0,
            WalkerOn='TRUE', LoginOn='FALSE', LoginWired='FALSE', BypassOn='TRUE',
            SiteChurn='TRUE', Offload='TRUE', Serial='TRUE', Deadline='TRUE',
            MergeMode='"upsert"', FixSolveLease='FALSE')
CFGS = {
  # ---- faithful model, safety properties expected to FAIL (findings) ----
  'MC_P1_revert':      (dict(), ['NoRevert'], []),
  'MC_P1b_revert_nowalker': (dict(WalkerOn='FALSE'), ['NoRevert'], []),
  'MC_P1c_revert_chapter':  (dict(WalkerOn='FALSE', NI=1, NC=1), ['NoCallRevert'], []),
  'MC_P2_lostwrite':   (dict(WalkerOn='FALSE', NI=1), ['NoLostWrite'], []),
  'MC_P3_resurrect':   (dict(WalkerOn='FALSE', NI=1), ['NoResurrection'], []),
  'MC_P4_login':       (dict(WalkerOn='FALSE', LoginOn='TRUE', NI=1), ['LoginVisible'], []),
  'MC_P4b_login_wired_upsert': (dict(WalkerOn='FALSE', LoginOn='TRUE', LoginWired='TRUE', NI=1),
                         ['LoginVisible'], []),
  'MC_P5_solver':      (dict(TotalFaults=1, NI=1), ['SingleSolver'], []),
  'MC_P5b_redundant':  (dict(WalkerOn='FALSE', TotalFaults=1), ['NoRedundantSolve'], []),
  'MC_P6_mainblock_walker': (dict(), ['NoMainBlock'], []),
  'MC_P6b_mainblock_login': (dict(WalkerOn='FALSE', LoginOn='TRUE'), ['NoMainBlock'], []),
  'MC_P7_durable':     (dict(WalkerOn='FALSE', RestartBudget=1, TotalFaults=1, NI=1), ['DurableCookies'], []),
  # ---- faithful model, properties expected to HOLD ----
  'MC_offload_only':   (dict(WalkerOn='FALSE', NI=1, TotalFaults=2),
                        ['TypeOK', 'NoMainBlock', 'SingleSolver'],
                        ['OpSettles', 'ChallengeResolves', 'ChapterFinishes']),
  'MC_live_full':      (dict(LoginOn='TRUE', NI=1, NC=0, MaxStamp=4, TotalFaults=1),
                        ['TypeOK'],
                        ['OpSettles', 'ChallengeResolves', 'MainUnblocks', 'ChapterFinishes']),
  # ---- proposed FIX (stamped merge + login wired): jar properties must HOLD ----
  'MC_fixed_stamped':  (dict(MergeMode='"stamped"', LoginOn='TRUE', LoginWired='TRUE', NI=1, MaxStamp=4, TotalFaults=1),
                        ['TypeOK', 'NoRevert', 'NoCallRevert', 'NoLostWrite', 'NoResurrection', 'LoginVisible'], []),
  'MC_fixed_stamped_2info': (dict(MergeMode='"stamped"', WalkerOn='FALSE', NI=2, NC=0, TotalFaults=1),
                        ['NoRevert', 'NoCallRevert', 'NoLostWrite', 'NoResurrection'], []),
  'MC_fixed_stamped_faults': (dict(MergeMode='"stamped"', WalkerOn='FALSE', NI=1, MaxStamp=4, TotalFaults=3),
                        ['NoRevert', 'NoLostWrite', 'NoResurrection'], []),
  # ---- story 48 FIX (EngineState F6): the per-module solve lease ----
  'MC_fix_solver':     (dict(TotalFaults=1, NI=1, FixSolveLease='TRUE'), ['TypeOK', 'SingleSolver'], []),
  'MC_fix_solver_parallel': (dict(WalkerOn='FALSE', Serial='FALSE', TotalFaults=1, FixSolveLease='TRUE'),
                        ['SingleSolver'], []),
  'MC_fix_solver_live': (dict(NI=1, NC=0, TotalFaults=1, FixSolveLease='TRUE'), ['TypeOK', 'SingleSolver'],
                        ['OpSettles', 'ChallengeResolves', 'WaiterResolves', 'WalkWaiterResolves']),
  'MC_witness_solve_reused': (dict(NI=1, NC=0, TotalFaults=1, FixSolveLease='TRUE'), [], ['W_SolveReused']),
  # ---- MUTANTS (a guard removed): TLC must FIND a violation ----
  'MC_mutant_exit0':     (dict(WalkerOn='FALSE', Exit0Budget=1, TotalFaults=1, NI=1), [], ['OpSettles']),
  'MC_mutant_nodeadline':(dict(WalkerOn='FALSE', Deadline='FALSE', TotalFaults=1, NI=1), [], ['OpSettles']),
  'MC_mutant_parallel':  (dict(WalkerOn='FALSE', Serial='FALSE', TotalFaults=1), ['SingleSolver'], []),
  'MC_mutant_inprocess': (dict(WalkerOn='FALSE', Offload='FALSE', NI=1), ['NoMainBlock'], []),
  'MC_mutant_upsert_vs_fixed': (dict(LoginOn='TRUE', LoginWired='TRUE', NI=1, MaxStamp=4, TotalFaults=1),
                        ['NoRevert', 'NoLostWrite', 'NoResurrection', 'LoginVisible'], []),
  # ---- HAPPY path liveness ----
  'MC_happy':          (dict(SiteChurn='FALSE', MergeMode='"stamped"', NI=2),
                        ['TypeOK'], ['HappyAllDone', 'OpSettles', 'MainUnblocks']),
  'MC_happy_code':     (dict(SiteChurn='FALSE', NI=1, NC=2), ['TypeOK'], ['HappyAllDone', 'OpSettles']),
  # ---- reachability WITNESSES (TLC must report the invariant violated) ----
  'MC_witness_info':     (dict(WalkerOn='FALSE'), ['W_InfoDone'], []),
  'MC_witness_chapter':  (dict(WalkerOn='FALSE', NI=0, NC=2), ['W_ChapterDone'], []),
  'MC_witness_solve':    (dict(WalkerOn='FALSE', NI=1, TotalFaults=1), ['W_SolveThenOk'], []),
  'MC_witness_rotation': (dict(WalkerOn='FALSE', NI=1), ['W_RotationMerged'], []),
  'MC_witness_crash':    (dict(WalkerOn='FALSE', NI=1, TotalFaults=1), ['W_CrashRecover'], []),
  'MC_witness_login':    (dict(WalkerOn='FALSE', LoginOn='TRUE', NI=0, NC=0), ['W_LoginOk'], []),
  'MC_witness_walk':     (dict(NI=0, NC=0), ['W_WalkOk'], []),
  'MC_witness_walksolve':(dict(NI=0, NC=0, TotalFaults=1), ['W_WalkSolved'], []),
}
for name, (over, invs, props) in CFGS.items():
    c = dict(BASE); c.update(over)
    lines = ['\\* generated by gen_cfgs.py', 'SPECIFICATION Spec', 'CONSTANTS']
    lines += ['  %s = %s' % (k, v) for k, v in c.items()]
    for i in invs: lines.append('INVARIANT ' + i)
    for p in props: lines.append('PROPERTY ' + p)
    lines.append('CHECK_DEADLOCK FALSE')
    open(name + '.cfg', 'w').write('\n'.join(lines) + '\n')
print(len(CFGS), 'configs')
