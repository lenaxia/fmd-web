#!/usr/bin/env python3
"""Generates the MC_*.cfg files of tla/SyncInstall (run: python3 gen_cfgs.py)."""

BASE = dict(
    Ids='{"c1"}', ApiW='{"a1"}', MaxUp=2, MaxUpChange=1, MaxIno=3, MaxApiCalls=1,
    Retries=3, MaxCrash=1, MaxNetFail=1, MaxStoreFail=0, MaxOp=0, MaxPinChange=0,
    MaxBadTree=0, Collide='FALSE', AllowBadUpstream='FALSE', ApiModule='FALSE', OpOffline='FALSE',
    MutInPlace='FALSE', MutReceiptFirst='FALSE', MutNoInvalidate='FALSE',
    MutShaFirst='FALSE', MutNoValidate='FALSE', MutSidecarAnySha='FALSE',
    MutRepend304='FALSE', MutNoBackup='FALSE',
    FixCatSingleFlight='FALSE', FixKeepPending='FALSE', FixVerifyInstalled='FALSE',
    FixValidate='FALSE', FixCancelRecheck='FALSE', FixRetryForever='FALSE',
)

# The catalog-path and bootstrap fixes AS SHIPPED in 0.5.0 (story 15
# tsk-ebony-steeple-loses, story 08 tsk-weathered-plaza-supports), reconciled
# against the merged code by story 31 (README §8). The module-tree fixes
# (F3 restore, F4a tree guard, F5 backup-left, F12 pin bump) are NOT modelled
# as flags; see README §8.
FIXED = dict(FixCatSingleFlight='TRUE', FixKeepPending='TRUE', FixVerifyInstalled='TRUE',
             FixValidate='TRUE', FixCancelRecheck='TRUE', FixRetryForever='TRUE')

SAFE = ("TypeOK NoPartialRead ReceiptConsistent InstalledComplete FtsMatches NoResurrect "
        "BootDoneInstalled TreeNeverLost NoBrokenTree NoMixedRegistry RegistryCurrent")

CFGS = {
    # ---- faithful, expected to HOLD ----
    "MC_catalog": (dict(), SAFE + " NoBadRead", "DoneStable", None),
    "MC_catalog2": (dict(Ids='{"c1","c2"}', MaxCrash=1, MaxNetFail=1, MaxUpChange=1, MaxApiCalls=1),
                    SAFE, "DoneStable", None),
    "MC_storage": (dict(MaxStoreFail=1, MaxNetFail=0, MaxCrash=0),
                   SAFE + " NoBadRead", "DoneStable", None),
    "MC_modules": (dict(ApiModule='TRUE', MaxStoreFail=0, MaxCrash=1, MaxBadTree=1,
                        MaxNetFail=1, ApiW='{}'),
                   "TypeOK NoBrokenTree NoMixedRegistry RegistryCurrent BootDoneInstalled",
                   "DoneStable", None),
    "MC_live": (dict(MaxNetFail=2, MaxCrash=1, ApiW='{}'), "TypeOK", None,
                "BootEventuallyDone"),
    "MC_live_api": (dict(MaxNetFail=1, MaxCrash=0, ApiModule="TRUE", MaxApiCalls=1, MaxUpChange=0), "TypeOK", None,
                    "BootEventuallyDone ApiModuleReturns WorkersReturn"),
    # ---- faithful, expected to be VIOLATED (findings) ----
    "MC_F1_collide_partial": (dict(Collide='TRUE', MaxCrash=0, MaxNetFail=0), "NoPartialRead", None, None),
    "MC_F1_collide_receipt": (dict(Collide='TRUE', MaxCrash=0, MaxNetFail=0), "ReceiptConsistent InstalledComplete", None, None),
    "MC_F2_lost_pending": (dict(MaxCrash=0, MaxNetFail=0), "NoLostPending", None, None),
    "MC_F3_swap_gap": (dict(ApiModule='TRUE', MaxCrash=1, MaxNetFail=0, ApiW='{}'), "TreeNeverLost", None, None),
    "MC_F4_mixed_sweep": (dict(ApiModule='TRUE', MaxCrash=1, MaxPinChange=1, MaxNetFail=0, ApiW='{}'),
                          "NoMixedRegistry", None, None),
    "MC_F5_stale_registry": (dict(ApiModule="TRUE", MaxCrash=1, MaxPinChange=1, MaxStoreFail=1, MaxNetFail=0, ApiW="{}"),
                             "RegistryCurrent", None, None),
    "MC_F6_retry_exhaust": (dict(MaxNetFail=3, MaxCrash=0, ApiW='{}'), "TypeOK", None, "BootEventuallyDone"),
    "MC_F7_cancel_done": (dict(MaxCrash=1, MaxNetFail=0, ApiW='{}'), "TypeOK", "CancelSticks", None),
    "MC_F8_bad_upstream": (dict(AllowBadUpstream='TRUE', MaxCrash=0, MaxNetFail=0, ApiW='{}'), "NoBadRead", None, None),
    "MC_F9_operator": (dict(MaxOp=1, MaxCrash=1, MaxNetFail=0, ApiW='{}'), "BootDoneInstalled", None, None),
    "MC_F10_resurrect_after_crash": (dict(MaxStoreFail=1, MaxCrash=1, MaxNetFail=0), "NoResurrect", None, None),
    "MC_operator_fts": (dict(MaxOp=1, MaxCrash=0, MaxNetFail=0, ApiW='{}'), "FtsMatches NoPartialRead", None, None),
    # ---- mutations: each MUST be violated ----
    "MC_mutant_inplace": (dict(MutInPlace='TRUE', MaxCrash=0, MaxNetFail=0, ApiW='{}'), "NoPartialRead", None, None),
    "MC_mutant_receiptfirst": (dict(MutReceiptFirst='TRUE', MaxNetFail=0, ApiW='{}'), "ReceiptConsistent", None, None),
    "MC_mutant_noinvalidate": (dict(MutNoInvalidate='TRUE', MaxNetFail=0), "ReceiptConsistent", None, None),
    "MC_mutant_shafirst": (dict(MutShaFirst='TRUE', MaxNetFail=0, ApiW='{}'), "NoLostPending", None, None),
    "MC_mutant_novalidate": (dict(MutNoValidate='TRUE', MaxBadTree=1, MaxNetFail=0, MaxCrash=0, ApiW='{}'),
                             "NoBrokenTree", None, None),
    "MC_mutant_sidecar": (dict(MutSidecarAnySha='TRUE', MaxOp=1, MaxCrash=0, MaxNetFail=0, ApiW='{}'),
                          "FtsMatches", None, None),
    "MC_mutant_repend": (dict(MutRepend304='TRUE', MaxNetFail=1, MaxCrash=0, MaxApiCalls=1), "NoResurrect", None, None),
    "MC_mutant_nobackup": (dict(MutNoBackup='TRUE', ApiModule='TRUE', MaxStoreFail=1, MaxCrash=0,
                                MaxNetFail=0, ApiW='{}'), "TreeNeverLost", None, None),
    # ---- reachability witnesses: each MUST be violated ----
    "MC_witness_bootdone": (dict(MaxCrash=0, MaxNetFail=0, ApiW='{}'), "NotBootDone", None, None),
    "MC_witness_updated": (dict(MaxCrash=0, MaxNetFail=0), "NotUpdated", None, None),
    "MC_witness_304": (dict(MaxCrash=0, MaxNetFail=0), "Not304", None, None),
    "MC_witness_ratestop": (dict(Ids='{"c1","c2"}', MaxCrash=0, MaxNetFail=1, MaxUpChange=0), "NotRateStop", None, None),
    "MC_witness_fts": (dict(MaxCrash=0, MaxNetFail=0, ApiW='{}'), "NotFts", None, None),
    "MC_witness_treeupgrade": (dict(ApiModule='TRUE', MaxPinChange=1, MaxCrash=1, MaxNetFail=0, ApiW='{}'),
                               "NotTreeUpgraded", None, None),
    "MC_witness_recovered": (dict(MaxCrash=1, MaxNetFail=0, ApiW='{}'), "NotRecoveredDone", None, None),
    "MC_witness_batchresume": (dict(MaxCrash=1, MaxNetFail=0, ApiW='{}'), "NotBatchResumed", None, None),
    "MC_witness_apimodule": (dict(ApiModule='TRUE', MaxCrash=0, MaxNetFail=0, ApiW='{}'), "NotApiModuleOk", None, None),
}

# ---- MC_catalog2 split (story 31): the full config does not finish in the
# CPU budget, so each pair of its failure budgets also runs on its own ----
CFGS["MC_catalog2_nocrash"] = (dict(CFGS["MC_catalog2"][0], MaxCrash=0), SAFE, "DoneStable", None)
CFGS["MC_catalog2_nonet"] = (dict(CFGS["MC_catalog2"][0], MaxNetFail=0), SAFE, "DoneStable", None)

# ---- the shipped (FIXED) variant: catalog2 + each catalog/bootstrap finding ----
FIXED_CFGS = {
    "MC_catalog2_fixed": ("MC_catalog2", SAFE + " NoLostPending NoBadRead"),
    "MC_catalog2_nocrash_fixed": ("MC_catalog2_nocrash", SAFE + " NoLostPending NoBadRead"),
    "MC_catalog2_nonet_fixed": ("MC_catalog2_nonet", SAFE + " NoLostPending NoBadRead"),
    "MC_fix_F1_collide_partial": ("MC_F1_collide_partial", None),
    "MC_fix_F1_collide_receipt": ("MC_F1_collide_receipt", None),
    "MC_fix_F2_lost_pending": ("MC_F2_lost_pending", None),
    "MC_fix_F6_retry_exhaust": ("MC_F6_retry_exhaust", None),
    "MC_fix_F7_cancel_done": ("MC_F7_cancel_done", None),
    "MC_fix_F8_bad_upstream": ("MC_F8_bad_upstream", None),
    "MC_fix_F9_operator": ("MC_F9_operator", None),
    "MC_fix_F10_resurrect_after_crash": ("MC_F10_resurrect_after_crash", None),
}
# F9 with the operator editing the data dir while the container is stopped
# (the 0.4.4 finding's scenario; an edit racing a running bootstrap cannot be
# prevented by any bootstrap logic, see README §8)
FIXED_CFGS["MC_fix_F9_operator_offline"] = ("MC_F9_operator", None)
CFGS["MC_F9_operator_offline"] = (dict(CFGS["MC_F9_operator"][0], OpOffline='TRUE'),
                                  "BootDoneInstalled", None, None)
for name, (src, invs) in FIXED_CFGS.items():
    over, src_invs, props, live = CFGS[src]
    CFGS[name] = (dict(over, **FIXED), invs if invs is not None else src_invs, props, live)
CFGS["MC_fix_F9_operator_offline"][0]["OpOffline"] = 'TRUE'

for name, (over, invs, props, live) in CFGS.items():
    c = dict(BASE, **over)
    lines = ["SPECIFICATION Spec", "CONSTANTS"]
    lines += [f"  {k} = {v}" for k, v in c.items()]
    lines.append("CONSTRAINT StateConstraint")
    lines.append("INVARIANTS " + invs)
    ps = " ".join(x for x in (props, live) if x)
    if ps:
        lines.append("PROPERTIES " + ps)
    lines.append("CHECK_DEADLOCK FALSE")
    open(f"{name}.cfg", "w").write("\n".join(lines) + "\n")
print(len(CFGS), "configs written")
