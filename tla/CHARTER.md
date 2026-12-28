# TLA+ modelling charter (shared by every model in tla/)

Toolchain: `/workspace/.local/tla/tlc` (TLC wrapper, -workers 2) and `/workspace/.local/tla/sany`
(parser) — tla2tools.jar at /workspace/.local/tla/tla2tools.jar, Java 25 via mise. PlusCal is
allowed (translate with `java -cp /workspace/.local/tla/tla2tools.jar pcal.trans Spec.tla`).

Each model lives in `tla/<ModelName>/` and contains:
- `<ModelName>.tla` — the spec. Every action carries a comment naming the code it models
  (`file:line`). Abstractions are stated explicitly at the top (what is modelled, what is not,
  and WHY the abstraction is sound for the properties checked).
- `MC.cfg` (or several `MC_*.cfg`) — small, explicit constants; runs in minutes, not hours.
- At least one MUTATION config/flag (e.g. `MC_mutant_*.cfg` toggling a CONSTANT that removes a
  guard the code relies on) proving each key property has teeth: TLC must FIND a violation there.
- `README.md` — the protocol in plain words; the property list (safety invariants + liveness with
  the fairness assumptions stated); how to run; RESULTS (state counts, time, pass/fail per
  config); every counterexample found against the FAITHFUL model, translated into a concrete code
  scenario, with a verdict: REAL BUG (confirmed in code), MODEL ARTIFACT (explain), or
  UNCONFIRMED. For REAL BUGs, cite the code and, where feasible, a reproducing vitest.

Rules:
- Model what the code DOES, not what the docs say it does. Where code and docs disagree, model the
  code and note the disagreement.
- Do NOT modify anything outside `tla/<ModelName>/` EXCEPT optional reproducing tests at
  `server/test/tla-repro/<model-kebab>-*.test.ts` (run with
  `node_modules/.bin/vitest run <file>`; must be offline). Never edit server/src, web/src, docs,
  or git state (no commits, no branch changes, no stash). No npm install/build.
- `. /workspace/.local/fmd-dev-env.sh` in every shell; use node_modules/.bin/<tool>, never npx.
- Other agents are running live app instances on ports 3101-3104 — do not touch them.
- Keep TLC runs bounded (state constraints / small constants); 8 cores are shared by several agents.

## Coverage requirement: happy AND unhappy paths (comprehensive)

Every model must cover BOTH:

1. Happy paths — the normal flows succeed. Prove they are actually REACHABLE (so the
   safety properties are not vacuously true on a model that deadlocks or never progresses):
   for each key success outcome (e.g. job done + file in library, catalog installed, chapter
   detected → inbox → downloaded, client converged) add a REACHABILITY WITNESS: an invariant
   `~(SuccessState)` in a `MC_witness_*.cfg` that TLC MUST violate, and record the witness trace
   length in the README. Also check the happy path's liveness under fairness.

2. Unhappy paths — enumerate every failure mode the code can encounter on this protocol and
   model each one as a nondeterministic action (bounded by a CONSTANT budget so TLC stays finite):
   - process crash / SIGTERM at EVERY step boundary, then restart + recovery code
   - network: timeout, connection reset, DNS failure, 4xx (403/404/429), 5xx, anti-bot challenge,
     slow/never-responding peer, partial/truncated body
   - storage: disk full, permission denied, file vanished/moved by the operator, corrupt or
     zero-byte file, rename failure, fsync failure where the code handles it
   - input: malformed/unexpected upstream data, upstream changing between two reads, duplicate
     or reordered requests/messages, retries of an already-applied operation
   - user/operator actions at ANY interleaving point: cancel, pause, resume, delete, disable,
     settings change, manual re-trigger, concurrent API calls, restart mid-operation
   - resource limits the code enforces: rate limits, slot/concurrency caps, queue/ring capacity,
     timeouts/deadlines, retry budgets and backoff exhaustion
   If the code does not handle a failure mode, MODEL IT ANYWAY (the environment can do it) and
   report what happens. If a failure mode is genuinely impossible for this protocol, say why.

README must include a COVERAGE MATRIX: rows = failure modes (above list, specialized to the
protocol) + happy paths; columns = modelled? (action name) / properties exercised / result
(holds, violated → finding ID, or not-applicable with reason). Also state for each liveness
property which failures are assumed to eventually stop (fairness / finite failure budget).
