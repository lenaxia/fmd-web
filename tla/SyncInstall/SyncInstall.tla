---------------------------- MODULE SyncInstall ----------------------------
(***************************************************************************)
(* fmd-web SYNC / INSTALL protocols: catalog DB sync (sync/db), module-tree *)
(* sync (sync/modules), and the D20 first-run bootstrap (runtime/          *)
(* bootstrap.ts + runtime-entry.ts retry driver), with crash recovery.     *)
(*                                                                         *)
(* All paths are relative to fmd-web/server/src/.                          *)
(*                                                                         *)
(* WHAT IS MODELLED                                                        *)
(*  - Upstream FMD2-DB: per-catalog blob version up[i] + commits head      *)
(*    counter; both move together (one commit per blob change).           *)
(*    ETag(blob v) = v; commit ETag = head.  Upstream can change at ANY    *)
(*    point (between commits call and blob fetch, mid-download, ...).      *)
(*  - The filesystem as INODES: ino[k] = content of inode k.  Directory   *)
(*    entries target[i] (= catalogs/<id>.db) and xdir[n] (= tmp/<id>.<n>.x/  *)
(*    <id>.db ) point at inodes.  rename moves an inode; open handles keep  *)
(*    the inode (POSIX).  Content: v>0 complete db of version v, -v = a    *)
(*    db file of version v still being written by 7z (PARTIAL), BAD = a    *)
(*    complete but malformed db shipped by upstream.  sha256(content) is   *)
(*    modelled as the content value itself (injective).                    *)
(*  - Catalog sync workers (CatalogSync.syncCatalog / syncChanged), one   *)
(*    "boot" worker driven by the bootstrap and ApiW workers driven by     *)
(*    POST /api/sync/catalog/:id and /all (api/app.ts:807-833).  Each      *)
(*    JS step between two awaits is ONE TLA+ action; a synchronous block   *)
(*    that the code runs without awaiting is split at every syscall but    *)
(*    guarded by `inSync` so that ONLY a crash, a 7z child process or the  *)
(*    upstream can interleave inside it (Node run-to-completion).          *)
(*  - The 7z child process (extract.ts:104-133) as its own concurrent      *)
(*    actor: ChildOpen (create/truncate the output file) and ChildDone.    *)
(*  - The tmp nonce `${Date.now()}-${process.pid}` (sync-service.ts:245):  *)
(*    when Collide=TRUE two installBlob calls of the same id that start in *)
(*    the same millisecond share the tmp extract dir.                      *)
(*  - BatchStateStore (batch-state.ts) with its in-memory cache (mX vars) and   *)
(*    the persisted file (dX vars); every mutate() saves the WHOLE cached doc,  *)
(*    a failing save leaves memory ahead of disk.                          *)
(*  - checkForUpdates (sync-service.ts:141-184): request, then the sync   *)
(*    block {pending := pending U known; save} ; {markChecked; save}.      *)
(*  - CatalogFileStore read side (catalog-store.ts): openCatalog's cached  *)
(*    handle keyed by file identity, the FTS sidecar cache keyed by        *)
(*    db_sha (ensureSidecar 340-353, rebuildSidecar 364-386), invalidate,  *)
(*    install receipts <id>.meta.json.  Readers are synchronous            *)
(*    better-sqlite3 calls => one atomic action each.                      *)
(*  - Module tree sync (sync/modules/service.ts:108-186, swap.ts),         *)
(*    including validation refusal, sync-state.json record, and the        *)
(*    registry sweep (engine/registry/module-sync.ts:151-170) that reads   *)
(*    the file list first and then each file after an await.               *)
(*  - Bootstrap stages + receipt skip + 3-attempt retry driver            *)
(*    (runtime-entry.ts:111-131), SIGTERM -> cancel() -> drain -> exit.    *)
(*  - Crash (SIGKILL / OOM / power loss / exit after drain) at every step  *)
(*    boundary: all memory reset, disk kept, 7z children die.              *)
(*                                                                         *)
(* WHAT IS NOT MODELLED (and why that is sound for the properties)         *)
(*  - Byte-level content / real hashes: an injective content id preserves  *)
(*    every equality the properties ask about.                             *)
(*  - The token bucket's arithmetic (rate-budget.ts): acquire() only       *)
(*    delays, never fails, FIFO; it cannot change WHICH states are         *)
(*    reachable, only timing. GitHub's own 403/429 IS modelled (DlRate).   *)
(*  - The tmp archive file (.7z) collision: overwriting it under a running *)
(*    7z can only make that extraction fail (CRC) or yield the other       *)
(*    version -- both are already nondeterministic outcomes here.          *)
(*  - Catalog ids outside `Ids` (known = bootstrap ids, assembly.ts:508).  *)
(*  - The on-disk FTS sidecar file: ensureSidecar never trusts it (memory  *)
(*    cache empty after restart => always rebuilt), so its crash state is  *)
(*    irrelevant except for leaked .build-* garbage (reported, not       *)
(*    checked).  Concurrent sidecar rebuilds cannot interleave in-process  *)
(*    (sync code) and fmd-web runs ONE server process per data dir.        *)
(*  - Module tree content is abstracted to the pin it was fetched for (1/2)*)
(*    or BADT (a tree the staged validation would refuse).                 *)
(***************************************************************************)
EXTENDS Integers, FiniteSets

CONSTANTS
  Ids,            \* catalog ids (bootstrap ids == known ids)
  ApiW,           \* API catalog sync workers (concurrent HTTP requests)
  MaxUp,          \* max upstream blob version
  MaxUpChange,    \* upstream change budget
  MaxIno,         \* inode budget (state constraint)
  MaxApiCalls,    \* budget of user-triggered API syncs
  Retries,        \* runtime-entry.ts:111 attempts = 3
  MaxCrash,       \* crash / SIGTERM budget
  MaxNetFail,     \* network failure budget (timeout/reset/DNS/5xx/404/429/truncated)
  MaxStoreFail,   \* storage failure budget (ENOSPC/EACCES/rename/fsync)
  MaxOp,          \* operator action budget (delete/replace files)
  MaxPinChange,   \* operator changes FMD_MODULES_SHA pin across a restart
  MaxBadTree,     \* upstream tree breakage above the tolerance threshold
  Collide,        \* tmp nonce Date.now()-pid can collide (faithful: TRUE)
  AllowBadUpstream, \* upstream may ship a malformed (but valid-7z) db
  ApiModule,      \* POST /api/sync/modules may be called
  OpOffline,      \* operator actions only while the process is down (before the next boot starts)
  \* ---- mutations (each removes a guard the code relies on) ----
  MutInPlace,       \* 7z extracts straight into catalogs/<id>.db
  MutReceiptFirst,  \* receipt written before the rename
  MutNoInvalidate,  \* invalidate() does not drop the old receipt
  MutShaFirst,      \* markChecked persisted before the pending set
  MutNoValidate,    \* swap the staged tree before validating it
  MutSidecarAnySha, \* ensureSidecar reuses the cached sidecar regardless of db_sha
  MutRepend304,     \* unchanged-check path re-saves a pre-await pending snapshot
  MutNoBackup,      \* swap deletes the old tree before the new one lands
  \* ---- FIX flags: the catalog-path fixes as shipped in 0.5.0 (stories 15
  \* and 08; FALSE = the 0.4.4 code the faithful configs model) ----
  FixCatSingleFlight, \* F1: a 2nd sync of one id joins the in-flight one (sync-service.ts syncCatalog)
  FixKeepPending,     \* F2: markFetched keeps an id re-pended during its install (pendGeneration)
  FixVerifyInstalled, \* NEW-1/F9: verify the installed copy before a conditional GET and in the bootstrap
  FixValidate,        \* F8: probe the extracted db before the rename (sync/db/integrity.ts)
  FixCancelRecheck,   \* F7: the bootstrap re-checks cancellation after each catalog and before done
  FixRetryForever     \* F6 (story 08): the bootstrap retries with capped backoff until done or SIGTERM

NoR  == 100   \* no receipt / no sidecar
BAD  == MaxUp + 1
BADT == 9
MIXED == 3
W  == ApiW \cup {"boot"}
MW == {"mboot", "mapi"}
SW == {"sboot", "sapi"}
Inos == 1..MaxIno

VARIABLES
  up, head, upCh,                                     \* upstream
  ino, target, receipt, xdir,                         \* catalog fs
  wpc, wid, wmode, wq, wetag, wver, wnonce, wrep, wfile, wsha, wres, \* catalog workers
  mPend, dPend, mEtag, dEtag, mSha, dSha, gUpAt,      \* batch state (+ghost)
  hIno, hSha, scSha, scData, gDone,                   \* read-side caches (+ghost gDone)
  sawPartial, sawBad, sawFts, saw304, sawRate, readOk, ftsOk, \* observations
  pin, lua, bkp, syncState, everTree, mpc, mstaged, mres, \* module tree
  reg, spc, slist, sn, smixed, sres,                  \* registry sweeps
  bpc, bstage, battempt, btoSync, bcur, ckpc, ckHead, ckChanged, ckUp, ckSnap, draining, \* bootstrap
  inSync, crashes, netf, storef, ops, pinch, apiCalls, badtree, gaveUp

upV   == <<up, head, upCh>>
fsV   == <<ino, target, receipt, xdir>>
wV    == <<wpc, wid, wmode, wq, wetag, wver, wnonce, wrep, wfile, wsha, wres>>
bV    == <<mPend, dPend, mEtag, dEtag, mSha, dSha, gUpAt>>
rV    == <<hIno, hSha, scSha, scData, gDone>>
obsV  == <<sawPartial, sawBad, sawFts, saw304, sawRate, readOk, ftsOk>>
modV  == <<pin, lua, bkp, syncState, everTree, mpc, mstaged, mres>>
swV   == <<reg, spc, slist, sn, smixed, sres>>
bootV == <<bpc, bstage, battempt, btoSync, bcur, ckpc, ckHead, ckChanged, ckUp, ckSnap, draining>>
ctlV  == <<inSync, crashes, netf, storef, ops, pinch, apiCalls, badtree, gaveUp>>
vars  == <<upV, fsV, wV, bV, rV, obsV, modV, swV, bootV, ctlV>>

Init ==
  /\ up = [i \in Ids |-> 1] /\ head = 1 /\ upCh = 0
  /\ ino = [k \in Inos |-> 0]
  /\ target = [i \in Ids |-> 0] /\ receipt = [i \in Ids |-> NoR]
  /\ xdir = [n \in W |-> 0]
  /\ wpc = [w \in W |-> "idle"] /\ wid = [w \in W |-> CHOOSE i \in Ids : TRUE]
  /\ wmode = [w \in W |-> "one"] /\ wq = [w \in W |-> {}]
  /\ wetag = [w \in W |-> 0] /\ wver = [w \in W |-> 0] /\ wnonce = [w \in W |-> w]
  /\ wrep = [w \in W |-> FALSE]
  /\ wfile = [w \in W |-> 0] /\ wsha = [w \in W |-> 0] /\ wres = [w \in W |-> "none"]
  /\ mPend = [i \in Ids |-> FALSE] /\ dPend = mPend
  /\ mEtag = [i \in Ids |-> 0] /\ dEtag = mEtag /\ mSha = 0 /\ dSha = 0
  /\ gUpAt = [i \in Ids |-> 0]
  /\ hIno = [i \in Ids |-> 0] /\ hSha = [i \in Ids |-> NoR]
  /\ scSha = [i \in Ids |-> NoR] /\ scData = [i \in Ids |-> NoR]
  /\ gDone = [i \in Ids |-> FALSE]
  /\ sawPartial = FALSE /\ sawBad = FALSE /\ sawFts = FALSE /\ saw304 = FALSE
  /\ sawRate = FALSE /\ readOk = FALSE /\ ftsOk = FALSE
  /\ pin = 1 /\ lua = 0 /\ bkp = [m \in MW |-> 0] /\ syncState = 0 /\ everTree = FALSE
  /\ mpc = [m \in MW |-> "idle"] /\ mstaged = [m \in MW |-> 0] /\ mres = [m \in MW |-> "none"]
  /\ reg = 0 /\ spc = [s \in SW |-> "idle"] /\ slist = [s \in SW |-> 0]
  /\ sn = [s \in SW |-> 0] /\ smixed = [s \in SW |-> FALSE] /\ sres = [s \in SW |-> "none"]
  /\ bpc = "start" /\ bstage = "idle" /\ battempt = 1 /\ btoSync = {} /\ bcur = CHOOSE i \in Ids : TRUE
  /\ ckpc = "idle" /\ ckHead = 0 /\ ckChanged = FALSE /\ ckUp = [i \in Ids |-> 0]
  /\ ckSnap = [i \in Ids |-> FALSE] /\ draining = FALSE
  /\ inSync = "none" /\ crashes = 0 /\ netf = 0 /\ storef = 0 /\ ops = 0
  /\ pinch = 0 /\ apiCalls = 0 /\ badtree = 0 /\ gaveUp = FALSE

\* A JS continuation may run only when no other synchronous block is open.
JS(p) == inSync \in {"none", p}
CanNet   == netf < MaxNetFail
CanStore == storef < MaxStoreFail

-----------------------------------------------------------------------------
(* Upstream *)

\* FMD2-DB pushes a new catalog version (one commit).
UpChange(i) ==
  /\ upCh < MaxUpChange /\ up[i] < MaxUp
  /\ up' = [up EXCEPT ![i] = @ + 1] /\ head' = head + 1 /\ upCh' = upCh + 1
  /\ UNCHANGED <<fsV, wV, bV, rV, obsV, modV, swV, bootV, ctlV>>

\* FMD2-DB pushes a malformed db inside a valid 7z (nothing validates it).
UpBad(i) ==
  /\ AllowBadUpstream /\ upCh < MaxUpChange /\ up[i] # BAD
  /\ up' = [up EXCEPT ![i] = BAD] /\ head' = head + 1 /\ upCh' = upCh + 1
  /\ UNCHANGED <<fsV, wV, bV, rV, obsV, modV, swV, bootV, ctlV>>

-----------------------------------------------------------------------------
(* Batch-state persistence helpers (batch-state.ts:408-414 mutate+save) *)

\* Save = write the whole cached document (temp + rename, atomic).
SaveOk(mp, me, ms) == /\ dPend' = mp /\ dEtag' = me /\ dSha' = ms
SaveFail == UNCHANGED <<dPend, dEtag, dSha>>

-----------------------------------------------------------------------------
(* Catalog sync workers *)

Busy(w) == wpc[w] \notin {"idle", "next"}

\* verifyInstalled (catalog-store.ts): the db exists, opens, answers the
\* masterlist probe (a partial or malformed file does not) and its bytes
\* match the receipt sha.
Verified(i) == /\ target[i] # 0 /\ receipt[i] # NoR /\ receipt[i] = ino[target[i]]
               /\ ino[target[i]] > 0 /\ ino[target[i]] # BAD
\* FixCatSingleFlight: some OTHER worker is running the sync of id i
FlightOn(i, w) == \E v \in W \ {w} : Busy(v) /\ wpc[v] # "join" /\ wid[v] = i

\* Worker w enters syncCatalog(i): reads the cached ETag (sync-service.ts:200).
\* FixVerifyInstalled: an ETag whose installed copy does not verify is dropped
\* and the GET is unconditional. The persisted clearEtag is folded into the
\* worker's own ETag choice: the cleared value is only ever read by the next
\* syncCatalog, which re-verifies and drops it again (abstraction, README §2).
\* FixKeepPending: wrep = "re-pended since this sync started" (the
\* pendGeneration snapshot taken at syncCatalogOnce entry).
StartFetch(w, i) ==
  /\ wid' = [wid EXCEPT ![w] = i]
  /\ wetag' = [wetag EXCEPT ![w] = IF FixVerifyInstalled /\ ~Verified(i) THEN 0 ELSE mEtag[i]]
  /\ wpc' = [wpc EXCEPT ![w] = IF FixCatSingleFlight /\ FlightOn(i, w) THEN "join" ELSE "dl"]
  /\ wres' = [wres EXCEPT ![w] = "none"]
  /\ wrep' = [wrep EXCEPT ![w] = FALSE]

\* A flight's result also resolves every worker that joined it (one promise).
Joiners(w) == {u \in W \ {w} : wpc[u] = "join" /\ wid[u] = wid[w]}
Finish(w, r) ==
  LET J == Joiners(w) IN
  /\ wres' = [u \in W |-> IF u = w \/ u \in J THEN r ELSE wres[u]]
  /\ wpc' = [u \in W |-> IF u = w \/ u \in J
                         THEN (IF wmode[u] = "all" THEN "next" ELSE "idle") ELSE wpc[u]]

\* POST /api/sync/catalog/:id (app.ts:807) -> syncService.syncCatalog (assembly.ts:1137)
ApiOne(w, i) ==
  /\ w \in ApiW /\ wpc[w] = "idle" /\ apiCalls < MaxApiCalls /\ JS(w) /\ ~draining
  /\ apiCalls' = apiCalls + 1
  /\ wmode' = [wmode EXCEPT ![w] = "one"]
  /\ StartFetch(w, i)
  /\ UNCHANGED <<upV, fsV, wq, wver, wnonce, wfile, wsha, bV, rV, obsV, modV, swV, bootV,
                 inSync, crashes, netf, storef, ops, pinch, badtree, gaveUp>>

\* POST /api/sync/catalog/all -> syncChanged(bootstrapIds) (assembly.ts:1159,
\* sync-service.ts:301-325): queue = ids U pending, sequential, break on rate limit.
ApiAll(w) ==
  /\ w \in ApiW /\ wpc[w] = "idle" /\ apiCalls < MaxApiCalls /\ JS(w) /\ ~draining
  /\ apiCalls' = apiCalls + 1
  /\ wmode' = [wmode EXCEPT ![w] = "all"]
  /\ wq' = [wq EXCEPT ![w] = Ids \cup {i \in Ids : mPend[i]}]
  /\ wpc' = [wpc EXCEPT ![w] = "next"] /\ wres' = [wres EXCEPT ![w] = "none"]
  /\ UNCHANGED <<upV, fsV, wid, wetag, wver, wnonce, wrep, wfile, wsha, bV, rV, obsV, modV, swV, bootV,
                 inSync, crashes, netf, storef, ops, pinch, badtree, gaveUp>>

\* syncChanged loop head (sync-service.ts:317-323).
NextInQueue(w) ==
  /\ wpc[w] = "next" /\ JS(w)
  /\ IF wres[w] = "ratelimited" \/ wq[w] = {}
       THEN /\ wpc' = [wpc EXCEPT ![w] = "idle"]
            /\ sawRate' = (sawRate \/ (wres[w] = "ratelimited" /\ wq[w] # {}))
            /\ UNCHANGED <<wid, wetag, wres, wq, wrep>>
       ELSE \E i \in wq[w] :
              /\ wq' = [wq EXCEPT ![w] = @ \ {i}]
              /\ StartFetch(w, i)
              /\ UNCHANGED sawRate
  /\ UNCHANGED <<upV, fsV, wmode, wver, wnonce, wfile, wsha, bV, rV,
                 sawPartial, sawBad, sawFts, saw304, readOk, ftsOk, modV, swV, bootV, ctlV>>

\* getBlob -> 304 (If-None-Match matched): markFetched outside the try
\* (sync-service.ts:211-214). A failing save throws out of syncCatalog.
Dl304(w) ==
  LET i == wid[w] IN
  /\ wpc[w] = "dl" /\ JS(w) /\ wetag[w] # 0 /\ wetag[w] = up[i]
  /\ mPend' = [mPend EXCEPT ![i] = IF FixKeepPending /\ wrep[w] THEN @ ELSE FALSE]
  /\ UNCHANGED <<mEtag, mSha, gUpAt>>
  /\ saw304' = TRUE /\ gDone' = [gDone EXCEPT ![i] = IF FixKeepPending /\ wrep[w] THEN @ ELSE TRUE]
  /\ \/ SaveOk(mPend', mEtag, mSha) /\ Finish(w, "unchanged") /\ UNCHANGED storef
     \/ CanStore /\ storef' = storef + 1 /\ SaveFail /\ Finish(w, "failed")
  /\ UNCHANGED <<upV, fsV, wid, wmode, wq, wetag, wver, wnonce, wrep, wfile, wsha, hIno, hSha, scSha, scData,
                 sawPartial, sawBad, sawFts, sawRate, readOk, ftsOk, modV, swV, bootV,
                 inSync, crashes, netf, ops, pinch, apiCalls, badtree, gaveUp>>

\* getBlob -> 200 with the CURRENT upstream version (may differ from what
\* the commits call saw: the blob URL is <dbUrl>/7z/<id>.7z on the branch).
Dl200(w) ==
  LET i == wid[w] IN
  /\ wpc[w] = "dl" /\ JS(w) /\ ~(wetag[w] # 0 /\ wetag[w] = up[i])
  /\ wver' = [wver EXCEPT ![w] = up[i]]
  /\ wpc' = [wpc EXCEPT ![w] = "xs"]
  /\ UNCHANGED <<upV, fsV, wid, wmode, wq, wetag, wnonce, wrep, wfile, wsha, wres, bV, rV, obsV,
                 modV, swV, bootV, ctlV>>

\* getBlob throws: timeout/reset/DNS/5xx/404 (no-catalog)/anti-bot page
\* status (http-client.ts:424-440, 442-476) -> 'failed', pending kept.
DlFail(w) ==
  /\ wpc[w] = "dl" /\ JS(w) /\ CanNet /\ netf' = netf + 1
  /\ Finish(w, "failed")
  /\ UNCHANGED <<upV, fsV, wid, wmode, wq, wetag, wver, wnonce, wrep, wfile, wsha, bV, rV, obsV,
                 modV, swV, bootV, inSync, crashes, storef, ops, pinch, apiCalls, badtree, gaveUp>>

\* 403/429 -> RateLimitedError (http-client.ts:430) -> batch stops (sync-service.ts:320).
DlRate(w) ==
  /\ wpc[w] = "dl" /\ JS(w) /\ CanNet /\ netf' = netf + 1
  /\ Finish(w, "ratelimited")
  /\ UNCHANGED <<upV, fsV, wid, wmode, wq, wetag, wver, wnonce, wrep, wfile, wsha, bV, rV, obsV,
                 modV, swV, bootV, inSync, crashes, storef, ops, pinch, apiCalls, badtree, gaveUp>>

\* installBlob start (sync-service.ts:243-251): nonce, write archive, spawn 7z.
\* Same-ms collision: share the nonce of a worker of the same id that has
\* just spawned its 7z (Date.now() and pid equal).
XStart(w) ==
  /\ wpc[w] = "xs" /\ JS(w)
  /\ \/ /\ \E n \in {w} \cup {v \in W \ {w} : Collide /\ wid[v] = wid[w] /\ wpc[v] = "xr"} :
             wnonce' = [wnonce EXCEPT ![w] = n]
        /\ wpc' = [wpc EXCEPT ![w] = "xr"]
        /\ UNCHANGED <<storef, wres>>
     \/ /\ CanStore /\ storef' = storef + 1          \* writeFileSync ENOSPC/EACCES
        /\ Finish(w, "failed") /\ UNCHANGED wnonce
  /\ UNCHANGED <<upV, fsV, wid, wmode, wq, wetag, wver, wrep, wfile, wsha, bV, rV, obsV,
                 modV, swV, bootV, inSync, crashes, netf, ops, pinch, apiCalls, badtree, gaveUp>>

\* Inode allocation: an inode is free when no directory entry links it and
\* no live 7z child holds it open (open reader handles are irrelevant: reads
\* are atomic and always re-stat the path).
Used == {target[i] : i \in Ids} \cup {xdir[n] : n \in W}
          \cup {wfile[w] : w \in {v \in W : wpc[v] = "xw"}}
Free == Inos \ Used
Alloc == CHOOSE k \in Free : \A j \in Free : k <= j

\* 7z child opens its output file (x -aoa: create or truncate in place).
\* Runs OUTSIDE the JS thread: allowed during another worker's sync block.
ChildOpen(w) ==
  LET i == wid[w]  n == wnonce[w] IN
  /\ wpc[w] = "xr"
  /\ IF MutInPlace
       THEN IF target[i] # 0
              THEN /\ ino' = [ino EXCEPT ![target[i]] = -wver[w]]
                   /\ wfile' = [wfile EXCEPT ![w] = target[i]]
                   /\ UNCHANGED <<target, xdir>>
              ELSE /\ Free # {}
                   /\ ino' = [ino EXCEPT ![Alloc] = -wver[w]]
                   /\ target' = [target EXCEPT ![i] = Alloc]
                   /\ wfile' = [wfile EXCEPT ![w] = Alloc]
                   /\ UNCHANGED xdir
       ELSE IF xdir[n] # 0
              THEN /\ ino' = [ino EXCEPT ![xdir[n]] = -wver[w]]
                   /\ wfile' = [wfile EXCEPT ![w] = xdir[n]]
                   /\ UNCHANGED <<target, xdir>>
              ELSE /\ Free # {}
                   /\ ino' = [ino EXCEPT ![Alloc] = -wver[w]]
                   /\ xdir' = [xdir EXCEPT ![n] = Alloc]
                   /\ wfile' = [wfile EXCEPT ![w] = Alloc]
                   /\ UNCHANGED target
  /\ wpc' = [wpc EXCEPT ![w] = "xw"]
  /\ UNCHANGED <<upV, receipt, wid, wmode, wq, wetag, wver, wnonce, wrep, wsha, wres, bV, rV, obsV,
                 modV, swV, bootV, ctlV>>

\* 7z finishes writing (into whatever inode it holds open, wherever linked).
ChildDone(w) ==
  /\ wpc[w] = "xw"
  /\ ino' = [ino EXCEPT ![wfile[w]] = wver[w]]
  /\ wpc' = [wpc EXCEPT ![w] = "xd"]
  /\ UNCHANGED <<upV, target, receipt, xdir, wid, wmode, wq, wetag, wver, wnonce, wrep, wfile,
                 wsha, wres, bV, rV, obsV, modV, swV, bootV, ctlV>>

\* 7z exits non-zero: CRC error on a truncated/corrupt body, ENOSPC,
\* 120 s timeout SIGKILL (extract.ts:115-131).
ChildFail(w) ==
  /\ wpc[w] = "xw"
  /\ \/ CanNet /\ netf' = netf + 1 /\ UNCHANGED storef
     \/ CanStore /\ storef' = storef + 1 /\ UNCHANGED netf
  /\ wpc' = [wpc EXCEPT ![w] = "xf"]
  /\ UNCHANGED <<upV, fsV, wid, wmode, wq, wetag, wver, wnonce, wrep, wfile, wsha, wres, bV, rV, obsV,
                 modV, swV, bootV, inSync, crashes, ops, pinch, apiCalls, badtree, gaveUp>>

\* extract rejected -> finally rmSync(extractDir) (sync-service.ts:281-291).
XFailed(w) ==
  /\ wpc[w] = "xf" /\ JS(w)
  /\ xdir' = [xdir EXCEPT ![wnonce[w]] = 0]
  /\ Finish(w, "failed")
  /\ UNCHANGED <<upV, ino, target, receipt, wid, wmode, wq, wetag, wver, wnonce, wrep, wfile,
                 wsha, bV, rV, obsV, modV, swV, bootV, ctlV>>

\* Sync block part 1 (sync-service.ts:257-275): listFiles, sha256, fsync,
\* invalidate() (closes handles, DROPS the receipt, catalog-store.ts:189-205).
I1(w) ==
  LET i == wid[w]  n == wnonce[w] IN
  /\ wpc[w] = "xd" /\ JS(w)
  /\ IF xdir[n] = 0 \/ MutInPlace
       THEN \* listFiles finds no db (dir removed by a colliding worker) -> throw
            \* (MutInPlace: nothing left to rename, the file already is the target)
            IF MutInPlace
              THEN /\ wsha' = [wsha EXCEPT ![w] = ino[target[i]]]
                   /\ receipt' = [receipt EXCEPT ![i] = ino[target[i]]]
                   /\ hIno' = [hIno EXCEPT ![i] = 0] /\ scSha' = [scSha EXCEPT ![i] = NoR]
                   /\ wpc' = [wpc EXCEPT ![w] = "im"] /\ inSync' = w
                   /\ UNCHANGED <<xdir, wres, storef>>
              ELSE /\ Finish(w, "failed")
                   /\ UNCHANGED <<xdir, wsha, receipt, hIno, scSha, inSync, storef>>
       ELSE IF FixValidate /\ (ino[xdir[n]] <= 0 \/ ino[xdir[n]] = BAD)
       THEN \* integrity probe refuses (CatalogIntegrityError): nothing is
            \* invalidated, the old db + receipt stay; finally rm the dir
            /\ xdir' = [xdir EXCEPT ![n] = 0] /\ Finish(w, "failed")
            /\ UNCHANGED <<wsha, receipt, hIno, scSha, inSync, storef>>
       ELSE \/ /\ wsha' = [wsha EXCEPT ![w] = ino[xdir[n]]]
               /\ receipt' = [receipt EXCEPT ![i] =
                               IF MutReceiptFirst THEN ino[xdir[n]]
                               ELSE IF MutNoInvalidate THEN @ ELSE NoR]
               /\ hIno' = [hIno EXCEPT ![i] = 0] /\ scSha' = [scSha EXCEPT ![i] = NoR]
               /\ wpc' = [wpc EXCEPT ![w] = "ir"] /\ inSync' = w
               /\ UNCHANGED <<xdir, wres, storef>>
            \/ /\ CanStore /\ storef' = storef + 1        \* fsync / open failure
               /\ xdir' = [xdir EXCEPT ![n] = 0] /\ Finish(w, "failed")
               /\ UNCHANGED <<wsha, receipt, hIno, scSha, inSync>>
  /\ UNCHANGED <<upV, ino, target, wid, wmode, wq, wetag, wver, wnonce, wrep, wfile, bV,
                 hSha, scData, gDone, obsV, modV, swV, bootV, crashes, netf, ops, pinch, apiCalls,
                 badtree, gaveUp>>

\* Sync block part 2: renameSync(extracted, target) (sync-service.ts:276).
I2(w) ==
  LET i == wid[w]  n == wnonce[w] IN
  /\ wpc[w] = "ir" /\ inSync = w
  /\ \/ /\ target' = [target EXCEPT ![i] = xdir[n]] /\ xdir' = [xdir EXCEPT ![n] = 0]
        /\ wpc' = [wpc EXCEPT ![w] = IF MutReceiptFirst THEN "im" ELSE "ic"]
        /\ UNCHANGED <<storef, wres, inSync>>
     \/ /\ CanStore /\ storef' = storef + 1                \* rename failure
        /\ xdir' = [xdir EXCEPT ![n] = 0] /\ Finish(w, "failed") /\ inSync' = "none"
        /\ UNCHANGED target
  /\ UNCHANGED <<upV, ino, receipt, wid, wmode, wq, wetag, wver, wnonce, wrep, wfile, wsha,
                 bV, rV, obsV, modV, swV, bootV, crashes, netf, ops, pinch, apiCalls, badtree, gaveUp>>

\* Sync block part 3: writeInstallReceipt (catalog-store.ts:157-163), then
\* the finally rmSync(extractDir) (sync-service.ts:288).
I3(w) ==
  LET i == wid[w]  n == wnonce[w] IN
  /\ wpc[w] = "ic" /\ inSync = w
  /\ xdir' = [xdir EXCEPT ![n] = 0]
  /\ \/ /\ receipt' = [receipt EXCEPT ![i] = wsha[w]]
        /\ wpc' = [wpc EXCEPT ![w] = "im"]
        /\ UNCHANGED <<storef, wres, inSync>>
     \/ /\ CanStore /\ storef' = storef + 1                \* receipt write ENOSPC
        /\ Finish(w, "failed") /\ inSync' = "none"
        /\ UNCHANGED receipt
  /\ UNCHANGED <<upV, ino, target, wid, wmode, wq, wetag, wver, wnonce, wrep, wfile, wsha,
                 bV, rV, obsV, modV, swV, bootV, crashes, netf, ops, pinch, apiCalls, badtree, gaveUp>>

\* Continuation after `await installBlob` (microtask, cannot be overtaken by
\* another macrotask): markFetched(i, response.etag) (sync-service.ts:225).
I4(w) ==
  LET i == wid[w] IN
  /\ wpc[w] = "im" /\ inSync = w
  /\ mPend' = [mPend EXCEPT ![i] = IF FixKeepPending /\ wrep[w] THEN @ ELSE FALSE]
  /\ mEtag' = [mEtag EXCEPT ![i] = wver[w]]
  /\ UNCHANGED <<mSha, gUpAt>>
  /\ \/ SaveOk(mPend', mEtag', mSha) /\ Finish(w, "updated") /\ UNCHANGED storef
     \/ CanStore /\ storef' = storef + 1 /\ SaveFail /\ Finish(w, "failed")
  /\ inSync' = "none" /\ gDone' = [gDone EXCEPT ![i] = IF FixKeepPending /\ wrep[w] THEN @ ELSE TRUE]
  /\ UNCHANGED <<upV, fsV, wid, wmode, wq, wetag, wver, wnonce, wrep, wfile, wsha, hIno, hSha, scSha, scData, obsV,
                 modV, swV, bootV, crashes, netf, ops, pinch, apiCalls, badtree, gaveUp>>

-----------------------------------------------------------------------------
(* Read side (catalog-store.ts) -- synchronous better-sqlite3 => atomic *)

\* openCatalog (213-232): reuse cached handle iff identity (size:mtime ~ the
\* inode and its content) unchanged, else reopen and re-hash.
OpenSha(i) == ino[target[i]]

\* latest/byTitle (235-260).
Browse(i) ==
  /\ JS("reader") /\ target[i] # 0
  /\ hIno' = [hIno EXCEPT ![i] = target[i]] /\ hSha' = [hSha EXCEPT ![i] = OpenSha(i)]
  /\ sawPartial' = (sawPartial \/ ino[target[i]] < 0)
  /\ sawBad' = (sawBad \/ ino[target[i]] = BAD)
  /\ readOk' = (readOk \/ (ino[target[i]] > 0 /\ ino[target[i]] # BAD))
  /\ UNCHANGED <<upV, fsV, wV, bV, scSha, scData, gDone, sawFts, saw304, sawRate, ftsOk,
                 modV, swV, bootV, ctlV>>

\* search -> ensureSidecar (340-353) -> rebuildSidecar from the PATH (364-386).
Search(i) ==
  /\ JS("reader") /\ target[i] # 0
  /\ LET sha == OpenSha(i)
         reuse == scSha[i] # NoR /\ (scSha[i] = sha \/ MutSidecarAnySha)
         nSha == IF reuse THEN scSha[i] ELSE sha
         nData == IF reuse THEN scData[i] ELSE ino[target[i]]
     IN /\ hIno' = [hIno EXCEPT ![i] = target[i]] /\ hSha' = [hSha EXCEPT ![i] = sha]
        /\ scSha' = [scSha EXCEPT ![i] = nSha] /\ scData' = [scData EXCEPT ![i] = nData]
        /\ sawFts' = (sawFts \/ nData # ino[target[i]] \/ nSha # nData)
        /\ sawPartial' = (sawPartial \/ nData < 0)
        /\ ftsOk' = (ftsOk \/ (nData > 0 /\ nData # BAD /\ nSha = nData))
  /\ UNCHANGED <<upV, fsV, wV, bV, gDone, sawBad, saw304, sawRate, readOk, modV, swV, bootV, ctlV>>

-----------------------------------------------------------------------------
(* Operator actions on the data dir *)

\* OpOffline: the operator edits the data dir only while the container is
\* stopped, i.e. after a restart and before the bootstrap has started.
OpWhen == OpOffline => (bpc = "start" /\ bstage = "idle" /\ crashes > 0)

OpDeleteDb(i) ==
  /\ ops < MaxOp /\ OpWhen /\ target[i] # 0 /\ JS("op") /\ ops' = ops + 1
  /\ target' = [target EXCEPT ![i] = 0]
  /\ UNCHANGED <<upV, ino, receipt, xdir, wV, bV, rV, obsV, modV, swV, bootV,
                 inSync, crashes, netf, storef, pinch, apiCalls, badtree, gaveUp>>

OpDeleteReceipt(i) ==
  /\ ops < MaxOp /\ OpWhen /\ receipt[i] # NoR /\ JS("op") /\ ops' = ops + 1
  /\ receipt' = [receipt EXCEPT ![i] = NoR]
  /\ UNCHANGED <<upV, ino, target, xdir, wV, bV, rV, obsV, modV, swV, bootV,
                 inSync, crashes, netf, storef, pinch, apiCalls, badtree, gaveUp>>

\* Operator copies another (complete) version of the db over the file.
OpReplace(i) ==
  /\ ops < MaxOp /\ OpWhen /\ target[i] # 0 /\ Free # {} /\ JS("op") /\ ops' = ops + 1
  /\ \E v \in 1..MaxUp :
       /\ v # ino[target[i]]
       /\ ino' = [ino EXCEPT ![Alloc] = v]
       /\ target' = [target EXCEPT ![i] = Alloc]
  /\ UNCHANGED <<upV, receipt, xdir, wV, bV, rV, obsV, modV, swV, bootV,
                 inSync, crashes, netf, storef, pinch, apiCalls, badtree, gaveUp>>

-----------------------------------------------------------------------------
(* Module tree sync (sync/modules/service.ts, swap.ts, state.ts) *)

\* POST /api/sync/modules (app.ts:792) -> syncService.syncModules (assembly.ts:1116).
ApiModuleSync ==
  /\ ApiModule /\ mpc["mapi"] = "idle" /\ apiCalls < MaxApiCalls /\ JS("mapi") /\ ~draining
  /\ apiCalls' = apiCalls + 1
  /\ mpc' = [mpc EXCEPT !["mapi"] = "fetch"] /\ mres' = [mres EXCEPT !["mapi"] = "none"]
  /\ UNCHANGED <<upV, fsV, wV, bV, rV, obsV, pin, lua, bkp, syncState, everTree, mstaged,
                 swV, bootV, inSync, crashes, netf, storef, ops, pinch, badtree, gaveUp>>

MFinish(m, r) ==
  /\ mres' = [mres EXCEPT ![m] = r]
  \* API path: after a successful sync, bootRegistry() sweeps (assembly.ts:1118)
  /\ mpc' = [mpc EXCEPT ![m] = IF m = "mapi" /\ r = "ok" THEN "sweep" ELSE "idle"]

\* stageArchiveSubtree (service.ts:203-263): codeload zipball / tarball.
MFetch(m) ==
  /\ mpc[m] = "fetch" /\ JS(m)
  /\ \/ /\ mstaged' = [mstaged EXCEPT ![m] = pin] /\ mpc' = [mpc EXCEPT ![m] = "validate"]
        /\ UNCHANGED <<netf, mres>>
     \/ /\ CanNet /\ netf' = netf + 1   \* fetch-failed / zip-corrupt / sha-mismatch / truncated
        /\ MFinish(m, "failed") /\ UNCHANGED mstaged
  /\ UNCHANGED <<upV, fsV, wV, bV, rV, obsV, pin, lua, bkp, syncState, everTree, swV, bootV,
                 inSync, crashes, storef, ops, pinch, apiCalls, badtree, gaveUp>>

\* validateStagedLuaTree (service.ts:129-145): over-threshold breakage refuses.
MValidate(m) ==
  /\ mpc[m] = "validate" /\ JS(m)
  /\ \/ /\ mpc' = [mpc EXCEPT ![m] = "swap1"] /\ UNCHANGED <<badtree, mres, mstaged>>
     \/ /\ badtree < MaxBadTree /\ badtree' = badtree + 1
        /\ IF MutNoValidate
             THEN /\ mstaged' = [mstaged EXCEPT ![m] = BADT]
                  /\ mpc' = [mpc EXCEPT ![m] = "swap1"] /\ UNCHANGED mres
             ELSE MFinish(m, "failed") /\ UNCHANGED mstaged
  /\ UNCHANGED <<upV, fsV, wV, bV, rV, obsV, pin, lua, bkp, syncState, everTree, swV, bootV,
                 inSync, crashes, netf, storef, ops, pinch, apiCalls, gaveUp>>

\* installStagedTree (swap.ts:345-366) + stateStore.record (service.ts:174):
\* one synchronous block, split per syscall.
\* swap1: existsSync + renameSync(target, backup)  |  first install: rename staged.
MSwap1(m) ==
  /\ mpc[m] = "swap1" /\ JS(m)
  /\ inSync' = m
  /\ IF lua = 0
       THEN /\ lua' = mstaged[m] /\ everTree' = TRUE
            /\ mpc' = [mpc EXCEPT ![m] = "record"] /\ UNCHANGED bkp
       ELSE /\ bkp' = [bkp EXCEPT ![m] = IF MutNoBackup THEN 0 ELSE lua]
            /\ lua' = 0 /\ mpc' = [mpc EXCEPT ![m] = "swap2"] /\ UNCHANGED everTree
  /\ UNCHANGED <<upV, fsV, wV, bV, rV, obsV, pin, syncState, mstaged, mres, swV, bootV,
                 crashes, netf, storef, ops, pinch, apiCalls, badtree, gaveUp>>

\* swap2: renameSync(staged, target); on failure roll the backup back.
MSwap2(m) ==
  /\ mpc[m] = "swap2" /\ inSync = m
  /\ \/ /\ lua' = mstaged[m] /\ everTree' = TRUE /\ mpc' = [mpc EXCEPT ![m] = "swap3"]
        /\ UNCHANGED <<storef, mres, inSync, bkp>>
     \/ /\ CanStore /\ storef' = storef + 1
        /\ lua' = bkp[m] /\ bkp' = [bkp EXCEPT ![m] = 0]
        /\ MFinish(m, "failed") /\ inSync' = "none" /\ UNCHANGED everTree
  /\ UNCHANGED <<upV, fsV, wV, bV, rV, obsV, pin, syncState, mstaged, swV, bootV,
                 crashes, netf, ops, pinch, apiCalls, badtree, gaveUp>>

\* swap3: rmSync(backup) -- may throw (EACCES/EBUSY) AFTER the new tree landed.
MSwap3(m) ==
  /\ mpc[m] = "swap3" /\ inSync = m
  /\ \/ /\ bkp' = [bkp EXCEPT ![m] = 0] /\ mpc' = [mpc EXCEPT ![m] = "record"]
        /\ UNCHANGED <<storef, mres, inSync>>
     \/ /\ CanStore /\ storef' = storef + 1 /\ UNCHANGED bkp
        /\ MFinish(m, "failed") /\ inSync' = "none"
  /\ UNCHANGED <<upV, fsV, wV, bV, rV, obsV, pin, lua, syncState, everTree, mstaged, swV, bootV,
                 crashes, netf, ops, pinch, apiCalls, badtree, gaveUp>>

\* FileSyncStateStore.record (state.ts:446-455), may throw on ENOSPC.
MRecord(m) ==
  /\ mpc[m] = "record" /\ inSync = m
  /\ inSync' = "none"
  /\ \/ /\ syncState' = mstaged[m] /\ MFinish(m, "ok") /\ UNCHANGED storef
     \/ /\ CanStore /\ storef' = storef + 1 /\ MFinish(m, "failed") /\ UNCHANGED syncState
  /\ UNCHANGED <<upV, fsV, wV, bV, rV, obsV, pin, lua, bkp, everTree, mstaged, swV, bootV,
                 crashes, netf, ops, pinch, apiCalls, badtree, gaveUp>>

\* API path hands over to its registry sweep (assembly.ts:1118-1119).
MApiSweep ==
  /\ mpc["mapi"] = "sweep" /\ spc["sapi"] = "idle" /\ JS("mapi")
  /\ spc' = [spc EXCEPT !["sapi"] = "begin"] /\ sres' = [sres EXCEPT !["sapi"] = "none"]
  /\ mpc' = [mpc EXCEPT !["mapi"] = "waitsweep"]
  /\ UNCHANGED <<upV, fsV, wV, bV, rV, obsV, pin, lua, bkp, syncState, everTree, mstaged, mres,
                 reg, slist, sn, smixed, bootV, ctlV>>

MApiDone ==
  /\ mpc["mapi"] = "waitsweep" /\ spc["sapi"] = "idle" /\ sres["sapi"] # "none"
  /\ mpc' = [mpc EXCEPT !["mapi"] = "idle"]
  /\ UNCHANGED <<upV, fsV, wV, bV, rV, obsV, pin, lua, bkp, syncState, everTree, mstaged, mres,
                 swV, bootV, ctlV>>

-----------------------------------------------------------------------------
(* Registry sweep (bootRegistry, assembly.ts:516-534; module-sync.ts:151-170) *)

\* discoverFiles() + treeSha(): the file list is read ONCE (readdir throws if
\* lua/modules is missing).
SweepBegin(s) ==
  /\ spc[s] = "begin" /\ JS(s)
  /\ IF lua = 0
       THEN /\ spc' = [spc EXCEPT ![s] = "idle"] /\ sres' = [sres EXCEPT ![s] = "failed"]
            /\ UNCHANGED <<slist, sn, smixed>>
       ELSE /\ slist' = [slist EXCEPT ![s] = lua] /\ sn' = [sn EXCEPT ![s] = 0]
            /\ smixed' = [smixed EXCEPT ![s] = FALSE] /\ spc' = [spc EXCEPT ![s] = "read"]
            /\ UNCHANGED sres
  /\ UNCHANGED <<upV, fsV, wV, bV, rV, obsV, modV, reg, bootV, ctlV>>

\* sweepFile: readSource(file) after an await -- reads the CURRENT tree.
SweepRead(s) ==
  /\ spc[s] = "read" /\ JS(s) /\ sn[s] < 2
  /\ sn' = [sn EXCEPT ![s] = @ + 1]
  /\ smixed' = [smixed EXCEPT ![s] = @ \/ lua # slist[s]]
  /\ UNCHANGED <<upV, fsV, wV, bV, rV, obsV, modV, reg, spc, slist, sres, bootV, ctlV>>

\* moduleRows = result.modules; moduleService.refresh(moduleRows): last writer wins.
SweepEnd(s) ==
  /\ spc[s] = "read" /\ JS(s) /\ sn[s] = 2
  /\ reg' = IF smixed[s] THEN MIXED ELSE slist[s]
  /\ spc' = [spc EXCEPT ![s] = "idle"] /\ sres' = [sres EXCEPT ![s] = "ok"]
  /\ UNCHANGED <<upV, fsV, wV, bV, rV, obsV, modV, slist, sn, smixed, bootV, ctlV>>

-----------------------------------------------------------------------------
(* Bootstrap (runtime/bootstrap.ts:105-189) + retry driver (runtime-entry.ts:111-131) *)

BUnch == UNCHANGED <<upV, fsV, wV, bV, rV, obsV, modV, swV, ctlV>>

\* enter('modules') (199-206: throws if cancelled) + skippedModuleSync (228-233).
BStart ==
  /\ bpc = "start" /\ JS("boot")
  /\ IF bstage = "cancelled"
       THEN bpc' = "exit" /\ UNCHANGED <<bstage, mpc, mres>>
       ELSE /\ bstage' = "modules"
            /\ IF lua # 0 /\ syncState # 0
                 THEN bpc' = "registry" /\ UNCHANGED <<mpc, mres>>
                 ELSE /\ bpc' = "waitMod"
                      /\ mpc' = [mpc EXCEPT !["mboot"] = "fetch"]
                      /\ mres' = [mres EXCEPT !["mboot"] = "none"]
  /\ UNCHANGED <<battempt, btoSync, bcur, ckpc, ckHead, ckChanged, ckUp, ckSnap, draining>>
  /\ UNCHANGED <<upV, fsV, wV, bV, rV, obsV, pin, lua, bkp, syncState, everTree, mstaged, swV, ctlV>>

BWaitMod ==
  /\ bpc = "waitMod" /\ mpc["mboot"] = "idle" /\ mres["mboot"] # "none" /\ JS("boot")
  /\ bpc' = IF mres["mboot"] = "ok" THEN "registry" ELSE "failed"
  /\ UNCHANGED <<bstage, battempt, btoSync, bcur, ckpc, ckHead, ckChanged, ckUp, ckSnap, draining>>
  /\ BUnch

\* enter('registry') -> bootRegistry() sweep.
BRegistry ==
  /\ bpc = "registry" /\ JS("boot") /\ spc["sboot"] = "idle"
  /\ IF bstage = "cancelled"
       THEN bpc' = "exit" /\ UNCHANGED <<bstage, spc, sres>>
       ELSE /\ bstage' = "registry" /\ bpc' = "waitSweep"
            /\ spc' = [spc EXCEPT !["sboot"] = "begin"] /\ sres' = [sres EXCEPT !["sboot"] = "none"]
  /\ UNCHANGED <<battempt, btoSync, bcur, ckpc, ckHead, ckChanged, ckUp, ckSnap, draining>>
  /\ UNCHANGED <<upV, fsV, wV, bV, rV, obsV, modV, reg, slist, sn, smixed, ctlV>>

BWaitSweep ==
  /\ bpc = "waitSweep" /\ spc["sboot"] = "idle" /\ sres["sboot"] # "none" /\ JS("boot")
  /\ bpc' = IF sres["sboot"] = "ok" THEN "catalogs" ELSE "failed"
  /\ UNCHANGED <<bstage, battempt, btoSync, bcur, ckpc, ckHead, ckChanged, ckUp, ckSnap, draining>>
  /\ BUnch

\* enter('catalogs'); toSync = ids WITHOUT a receipt file (153-164);
\* checkForUpdates only if toSync # {} (165-170).
BCatalogs ==
  /\ bpc = "catalogs" /\ JS("boot")
  /\ IF bstage = "cancelled"
       THEN bpc' = "exit" /\ UNCHANGED <<bstage, btoSync, ckpc>>
       ELSE /\ bstage' = "catalogs"
            /\ btoSync' = {i \in Ids : IF FixVerifyInstalled THEN ~Verified(i) ELSE receipt[i] = NoR}
            /\ IF btoSync' = {} THEN bpc' = "loop" /\ UNCHANGED ckpc
                                ELSE bpc' = "check" /\ ckpc' = "req"
  /\ ckSnap' = mPend      \* checkForUpdates' first state.load() (line 145)
  /\ UNCHANGED <<battempt, bcur, ckHead, ckChanged, ckUp, draining>>
  /\ BUnch

\* checkForUpdates response (141-162). 304 when the commit ETag matches.
\* ckSnap = the pre-await pending snapshot (only used by MutRepend304).
CheckResp ==
  /\ bpc = "check" /\ ckpc = "req" /\ JS("boot")
  /\ \/ /\ mSha # 0 /\ mSha = head                 \* 304: no state written
        /\ ckChanged' = FALSE /\ ckHead' = head /\ ckUp' = up
        /\ IF MutRepend304 THEN ckpc' = "save1" /\ UNCHANGED bpc
                           ELSE ckpc' = "idle" /\ bpc' = "loop"
        /\ UNCHANGED netf
     \/ /\ ~(mSha # 0 /\ mSha = head)               \* 200 with head sha
        /\ ckHead' = head /\ ckUp' = up /\ ckChanged' = (head # mSha)
        /\ ckpc' = IF MutShaFirst THEN "save2" ELSE "save1"
        /\ UNCHANGED <<netf, bpc>>
     \/ /\ CanNet /\ netf' = netf + 1               \* network / malformed JSON / no commits
        /\ ckpc' = "idle" /\ bpc' = "failed"
        /\ UNCHANGED <<ckChanged, ckHead, ckUp>>
  /\ UNCHANGED <<bstage, battempt, btoSync, bcur, ckSnap, draining>>
  /\ UNCHANGED <<upV, fsV, wV, bV, rV, obsV, modV, swV, inSync, crashes, storef, ops, pinch,
                 apiCalls, badtree, gaveUp>>

\* Where the check goes after its pending save.
AfterSave1 == IF MutShaFirst \/ ~ckChanged THEN "done" ELSE "save2"

\* sync block: if (changed) { pending := pending U known; save }  (165-176)
\* MutRepend304: the unchanged path ALSO saves the pre-await snapshot.
CheckSave1 ==
  /\ bpc = "check" /\ ckpc = "save1" /\ JS("check")
  /\ LET np == IF ckChanged THEN [i \in Ids |-> TRUE] ELSE ckSnap
     IN IF ckChanged \/ MutRepend304
          THEN /\ mPend' = np
               /\ gDone' = IF ckChanged THEN [i \in Ids |-> FALSE] ELSE gDone
               \* pendGeneration bump: every in-flight sync was re-pended
               /\ wrep' = IF FixKeepPending /\ ckChanged
                         THEN [w \in W |-> wrep[w] \/ (Busy(w) /\ wpc[w] # "join")]
                         ELSE wrep
               /\ \/ /\ SaveOk(np, mEtag, mSha) /\ UNCHANGED storef
                     /\ IF AfterSave1 = "done"
                          THEN ckpc' = "idle" /\ bpc' = "loop" /\ inSync' = "none"
                          ELSE ckpc' = "save2" /\ inSync' = "check" /\ UNCHANGED bpc
                  \/ /\ CanStore /\ storef' = storef + 1 /\ SaveFail
                     /\ ckpc' = "idle" /\ bpc' = "failed" /\ inSync' = "none"
          ELSE /\ UNCHANGED <<mPend, gDone, dPend, dEtag, dSha, storef, wrep>>
               /\ ckpc' = "save2" /\ inSync' = "check" /\ UNCHANGED bpc
  /\ UNCHANGED <<mEtag, mSha, gUpAt>>
  /\ UNCHANGED <<bstage, battempt, btoSync, bcur, ckHead, ckChanged, ckUp, ckSnap, draining>>
  /\ UNCHANGED <<upV, fsV, wpc, wid, wmode, wq, wetag, wver, wnonce, wfile, wsha, wres,
                 hIno, hSha, scSha, scData, obsV, modV, swV,
                 crashes, netf, ops, pinch, apiCalls, badtree, gaveUp>>

\* markChecked(headSha, etag); save (177, batch-state.ts:434-439).
CheckSave2 ==
  /\ bpc = "check" /\ ckpc = "save2" /\ JS("check")
  /\ mSha' = ckHead
  /\ gUpAt' = ckUp
  /\ \/ /\ SaveOk(mPend, mEtag, ckHead) /\ UNCHANGED storef
        /\ IF MutShaFirst
             THEN ckpc' = "save1" /\ inSync' = "check" /\ UNCHANGED bpc
             ELSE ckpc' = "idle" /\ bpc' = "loop" /\ inSync' = "none"
     \/ /\ CanStore /\ storef' = storef + 1 /\ SaveFail
        /\ ckpc' = "idle" /\ bpc' = "failed" /\ inSync' = "none"
  /\ UNCHANGED <<mPend, mEtag>>
  /\ UNCHANGED <<bstage, battempt, btoSync, bcur, ckHead, ckChanged, ckUp, ckSnap, draining>>
  /\ UNCHANGED <<upV, fsV, wV, rV, obsV, modV, swV, crashes, netf, ops, pinch, apiCalls, badtree, gaveUp>>

\* for (const id of toSync) { syncCatalog(id); failed => throw } (171-178).
BLoop ==
  /\ bpc = "loop" /\ JS("boot") /\ wpc["boot"] = "idle"
  /\ IF btoSync = {}
       THEN /\ IF FixCancelRecheck /\ bstage = "cancelled"
               THEN bpc' = "exit" /\ UNCHANGED bstage      \* F7 fix: checkCancelled before done
               ELSE bstage' = "done" /\ bpc' = "fin"       \* 0.4.4: no cancel check here
            /\ UNCHANGED <<btoSync, bcur, wid, wetag, wpc, wres, wmode, wrep>>
       ELSE \E i \in btoSync :
              /\ bcur' = i /\ bpc' = "waitCat" /\ wmode' = [wmode EXCEPT !["boot"] = "one"]
              /\ StartFetch("boot", i)
              /\ UNCHANGED <<bstage, btoSync>>
  /\ UNCHANGED <<battempt, ckpc, ckHead, ckChanged, ckUp, ckSnap, draining>>
  /\ UNCHANGED <<upV, fsV, wq, wver, wnonce, wfile, wsha, bV, rV, obsV, modV, swV, ctlV>>

BWaitCat ==
  /\ bpc = "waitCat" /\ wpc["boot"] = "idle" /\ wres["boot"] # "none" /\ JS("boot")
  /\ IF FixCancelRecheck /\ bstage = "cancelled"
       THEN bpc' = "exit" /\ UNCHANGED btoSync           \* F7 fix: checkCancelled after each sync
     ELSE IF wres["boot"] \in {"failed", "ratelimited"}
       THEN bpc' = "failed" /\ UNCHANGED btoSync
       ELSE bpc' = "loop" /\ btoSync' = btoSync \ {bcur}
  /\ UNCHANGED <<bstage, battempt, bcur, ckpc, ckHead, ckChanged, ckUp, ckSnap, draining>>
  /\ BUnch

\* catch (181-188) + driver (runtime-entry.ts:111-131).
BFailed ==
  /\ bpc = "failed" /\ JS("boot")
  /\ IF bstage = "cancelled"
       THEN bpc' = "exit" /\ UNCHANGED <<bstage, battempt, gaveUp>>
       ELSE /\ bstage' = "failed"
            /\ IF FixRetryForever                          \* runUntilDone: capped backoff, no limit
                 THEN /\ bpc' = "start" /\ UNCHANGED gaveUp
                      /\ battempt' = (IF battempt < Retries THEN battempt + 1 ELSE battempt)
               ELSE IF battempt < Retries
                 THEN bpc' = "start" /\ battempt' = battempt + 1 /\ UNCHANGED gaveUp
                 ELSE bpc' = "gaveup" /\ gaveUp' = TRUE /\ UNCHANGED battempt
  /\ UNCHANGED <<btoSync, bcur, ckpc, ckHead, ckChanged, ckUp, ckSnap, draining>>
  /\ UNCHANGED <<upV, fsV, wV, bV, rV, obsV, modV, swV, inSync, crashes, netf, storef, ops,
                 pinch, apiCalls, badtree>>

-----------------------------------------------------------------------------
(* SIGTERM, crash, restart *)

\* SIGTERM -> drain -> bootstrap.cancel() (bootstrap.ts:192-197, runtime-entry.ts:54-61).
SigTerm ==
  /\ ~draining /\ crashes < MaxCrash
  /\ draining' = TRUE
  \* FixRetryForever: a failed bootstrap is backing off and cancel() wakes and
  \* abandons it, so only `done` survives a SIGTERM (bootstrap.ts cancel()).
  /\ bstage' = IF bstage \notin ({"done"} \cup (IF FixRetryForever THEN {} ELSE {"failed"}))
               THEN "cancelled" ELSE bstage
  /\ UNCHANGED <<bpc, battempt, btoSync, bcur, ckpc, ckHead, ckChanged, ckUp, ckSnap>>
  /\ UNCHANGED <<upV, fsV, wV, bV, rV, obsV, modV, swV, ctlV>>

\* Restart: memory lost, disk (ino/target/receipt/d*/lua/syncState) kept.
\* Tmp dirs become unreachable garbage (fresh nonces after restart).
\* Optionally the operator changes the module pin across the restart.
Restart ==
  /\ ino' = ino /\ target' = target /\ receipt' = receipt
  /\ xdir' = [n \in W |-> 0]
  /\ wpc' = [w \in W |-> "idle"] /\ wres' = [w \in W |-> "none"] /\ wq' = [w \in W |-> {}]
  /\ wfile' = [w \in W |-> 0]
  /\ wrep' = [w \in W |-> FALSE]
  /\ UNCHANGED <<wid, wmode, wetag, wver, wnonce, wsha>>
  /\ mPend' = dPend /\ mEtag' = dEtag /\ mSha' = dSha
  /\ UNCHANGED <<dPend, dEtag, dSha, gUpAt>>
  /\ hIno' = [i \in Ids |-> 0] /\ hSha' = [i \in Ids |-> NoR]
  /\ scSha' = [i \in Ids |-> NoR] /\ scData' = [i \in Ids |-> NoR] /\ UNCHANGED gDone
  /\ \E p \in {pin} \cup (IF pinch < MaxPinChange THEN {1, 2} ELSE {}) :
       /\ pin' = p /\ pinch' = IF p # pin THEN pinch + 1 ELSE pinch
  /\ bkp' = [m \in MW |-> 0]    \* orphaned .lua.previous-* dirs: never restored
  /\ mpc' = [m \in MW |-> "idle"] /\ mres' = [m \in MW |-> "none"]
  /\ UNCHANGED <<lua, syncState, everTree, mstaged>>
  /\ reg' = 0 /\ spc' = [s \in SW |-> "idle"] /\ sres' = [s \in SW |-> "none"]
  /\ UNCHANGED <<slist, sn, smixed>>
  /\ bpc' = "start" /\ bstage' = "idle" /\ battempt' = 1 /\ btoSync' = {}
  /\ ckpc' = "idle" /\ draining' = FALSE
  /\ UNCHANGED <<bcur, ckHead, ckChanged, ckUp, ckSnap>>
  /\ inSync' = "none" /\ crashes' = crashes + 1 /\ gaveUp' = FALSE
  /\ UNCHANGED <<upV, obsV, netf, storef, ops, apiCalls, badtree>>

\* Hard crash at any point (SIGKILL/OOM/power) -- budgeted.
Crash == /\ crashes < MaxCrash /\ ~draining /\ Restart

\* process.exit after drain (runtime-entry.ts:72-97) -- forced within 10 s.
Exit == /\ draining /\ Restart

-----------------------------------------------------------------------------

Env ==
  \/ \E i \in Ids : UpChange(i) \/ UpBad(i) \/ OpDeleteDb(i) \/ OpDeleteReceipt(i) \/ OpReplace(i)
  \/ \E w \in ApiW : ApiAll(w) \/ \E i \in Ids : ApiOne(w, i)
  \/ ApiModuleSync
  \/ SigTerm \/ Crash

Readers == \E i \in Ids : Browse(i) \/ Search(i)

\* Progress steps (each a deterministic-success or env-chosen branch).
WorkerStep(w) ==
  \/ NextInQueue(w) \/ Dl304(w) \/ Dl200(w) \/ DlFail(w) \/ DlRate(w) \/ XStart(w)
  \/ ChildOpen(w) \/ ChildDone(w) \/ ChildFail(w) \/ XFailed(w)
  \/ I1(w) \/ I2(w) \/ I3(w) \/ I4(w)
ModStep(m) == MFetch(m) \/ MValidate(m) \/ MSwap1(m) \/ MSwap2(m) \/ MSwap3(m) \/ MRecord(m)
SweepStep(s) == SweepBegin(s) \/ SweepRead(s) \/ SweepEnd(s)
BootStep ==
  \/ BStart \/ BWaitMod \/ BRegistry \/ BWaitSweep \/ BCatalogs \/ CheckResp
  \/ CheckSave1 \/ CheckSave2 \/ BLoop \/ BWaitCat \/ BFailed

Next ==
  \/ Env \/ Readers \/ Exit
  \/ \E w \in W : WorkerStep(w)
  \/ \E m \in MW : ModStep(m)
  \/ \E s \in SW : SweepStep(s)
  \/ MApiSweep \/ MApiDone
  \/ BootStep

\* Fairness: every protocol step is weakly fair (the event loop, 7z, the
\* network eventually answer); failures/crash/upstream/operator/API calls
\* are NOT fair -- they are finite because of their budgets.
Fairness ==
  /\ \A w \in W : WF_vars(WorkerStep(w))
  /\ \A m \in MW : WF_vars(ModStep(m))
  /\ \A s \in SW : WF_vars(SweepStep(s))
  /\ WF_vars(MApiSweep) /\ WF_vars(MApiDone) /\ WF_vars(BootStep) /\ WF_vars(Exit)

\* "Upstream eventually available" = every failure budget is finite, so after
\* the last failure only success branches remain enabled and WF forces them.
Spec == Init /\ [][Next]_vars /\ Fairness

\* Bounding is done by budgets + inode reuse (Alloc); no extra constraint.
StateConstraint == TRUE

-----------------------------------------------------------------------------
(* SAFETY *)

TypeOK ==
  /\ wpc \in [W -> {"idle","next","join","dl","xs","xr","xw","xd","xf","ir","ic","im"}]
  /\ bpc \in {"start","waitMod","registry","waitSweep","catalogs","check","loop",
              "waitCat","failed","fin","gaveup","exit"}
  /\ lua \in {0, 1, 2, BADT}

\* P1 readers never observe a partial catalog (browse, search, FTS build).
NoPartialRead == ~sawPartial

\* P1b readers never observe an unvalidated malformed upstream db.
NoBadRead == ~sawBad

\* P2 receipt <=> installed db with matching sha (outside an open sync block).
ReceiptConsistent ==
  inSync \notin W =>
    \A i \in Ids : receipt[i] # NoR => (target[i] # 0 /\ receipt[i] = ino[target[i]])

\* P2b the visible catalog file is never a partial one at rest (no 7z
\* writer can still be writing an installed inode).
InstalledComplete == \A i \in Ids : target[i] # 0 => ino[target[i]] >= 0

\* P4 batch resume never loses a pending id: once a head sha is persisted,
\* every id is either still pending, or its recorded etag is at least the
\* upstream version that head carried (or a fetch of it is in flight).
NoLostPending ==
  \A i \in Ids :
    (inSync # "check" /\ dSha # 0 /\ ~dPend[i] /\ ~(\E w \in W : Busy(w) /\ wid[w] = i))
       => dEtag[i] >= gUpAt[i]

\* P5 FTS sidecar matches its catalog's db_sha, never serves another version.
FtsMatches == ~sawFts /\ \A i \in Ids : scSha[i] # NoR => scSha[i] = scData[i]

\* P7 module tree: previous good tree never lost outside the swap block;
\* never a tree that failed validation.
TreeNeverLost == (inSync \notin MW) => (everTree => lua # 0)
NoBrokenTree  == lua # BADT

\* P8 the registry is never built from a mixed (half-swapped) tree and, at
\* quiescence, never points at a tree that is no longer installed.
NoMixedRegistry == reg # MIXED
ModQuiet == (\A m \in MW : mpc[m] = "idle") /\ (\A s \in SW : spc[s] = "idle") /\ bpc \notin {"waitMod","waitSweep","registry"}
RegistryCurrent == ModQuiet => reg \in {0, lua}

\* P6 bootstrap done => everything it promised is installed (no operator).
BootDoneInstalled ==
  (bstage = "done" /\ inSync = "none") =>
     (lua # 0 /\ reg # 0 /\ \A i \in Ids : target[i] # 0)

(* ACTION properties *)

\* P4b a completed id (dropped by markFetched) is only re-added to the
\* in-memory pending set by a check that saw a NEW head (gDone is a ghost
\* "completed since the last head change").
NoResurrect == \A i \in Ids : mPend[i] => ~gDone[i]

\* P6b a done bootstrap is never undone within a process lifetime.
DoneStable == [][bstage = "done" => (bstage' = "done" \/ crashes' = crashes + 1)]_vars

\* P6c a cancelled bootstrap is not later reported done.
CancelSticks == [][bstage = "cancelled" => (bstage' # "done" \/ crashes' = crashes + 1)]_vars

(* LIVENESS *)

\* P6d bootstrap eventually reaches done (finite failures, fair progress).
BootEventuallyDone == <>(bstage = "done")

\* API module sync eventually returns.
ApiModuleReturns == [](mpc["mapi"] # "idle" ~> mpc["mapi"] = "idle")

\* Every catalog worker eventually returns.
WorkersReturn == \A w \in W : [](Busy(w) ~> ~Busy(w))

(* REACHABILITY WITNESSES (TLC must VIOLATE these) *)
NotBootDone       == ~(bstage = "done" /\ \A i \in Ids : target[i] # 0 /\ readOk)
NotUpdated        == ~(\E i \in Ids : target[i] # 0 /\ ino[target[i]] = 2 /\ receipt[i] = 2 /\ dEtag[i] = 2)
Not304            == ~saw304
NotRateStop       == ~sawRate
NotFts            == ~ftsOk
NotTreeUpgraded   == ~(lua = 2 /\ reg = 2 /\ syncState = 2 /\ everTree /\ pinch > 0)
NotRecoveredDone  == ~(crashes > 0 /\ bstage = "done")
NotBatchResumed   == ~(crashes > 0 /\ dSha # 0 /\ \A i \in Ids : ~dPend[i] /\ dEtag[i] >= gUpAt[i] /\ dEtag[i] > 0)
NotApiModuleOk    == ~(mres["mapi"] = "ok" /\ mpc["mapi"] = "idle" /\ reg = lua /\ lua # 0)
=============================================================================
