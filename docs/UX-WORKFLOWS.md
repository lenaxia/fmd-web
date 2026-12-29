# fmd-web — UX Workflows (the canonical contract)

**Status:** the deliverable of the UX workflow redesign lane (`tsk-cozy-piano-verifies`, five workers lost; landed by its closeout `tsk-verdant-crown-rushes`). This document is the CONTRACT: the page inventory with verdicts, the eight canonical workflows, the seven invariants, the R1–R7 requirements map, and the P1/P2 findings with their follow-up story IDs. Read with `docs/UX-PARITY.md` + `docs/DESIGN-NORTHSTAR.md` (the D1 five-stage model this redesign conforms to — it does not redraw the pipe-with-inbox identity) and `docs/UX-AUDIT.md` (the per-page audit whose remediations precede this contract).

**The owner-reported defect this lane closes** (v0.4.1, live): *"The UX is way too confusing. It is not clear how to enable a site — when I search, everything shows no catalog installed. There are multiple ways to list all sites and it's confusing."* Two root causes, both fixed here: exclusion messaging that told users sites were SKIPPED with no action to install a catalog (a dead end), and site lists in several inconsistent shapes. The fix vocabulary: the ONE canonical site-management surface (Settings → Websites, the registry promoted), every other site list a scoped picker that LINKS to it, and the search→install hand-off with return-to-origin (W3).

---

## A. Page inventory

Verdicts are measured against the invariants (§C). **keep** = serves its workflow and passes the invariants · **rework** = serves the workflow but violates an invariant · **merge** = should fold into another surface.

| Page / section | Route | Purpose (one line) | Workflow | Verdict |
|---|---|---|---|---|
| **App shell** — header + tab row + bottom nav | global | one persistent identity: brand, 6 destinations, theme toggle | all | **resolved (I4)** — Library folded under Downloads as a segmented view (`tsk-surging-deckhand-recants`); nav = Inbox · Browse · Favorites · Downloads · Attention · Settings |
| **App shell** — command palette | ⌘K / `/` | jump to any page, search, site, or action | all | keep |
| **App shell** — first-run bootstrap banner | global | D20 module/catalog sync progress on a virgin data dir | W1 | keep |
| **Inbox** — the new-chapters feed | `#/inbox` (default route) | what arrived since you last looked, grouped by series (newest chapter first), per-row Seen, per-series Download all / Seen all + Caught-up | W4 | keep |
| **Inbox** — archive view | `#/inbox?view=archive` | the 30-day seen history | W4 | keep |
| **Inbox** — caught-up empty state | `#/inbox` (empty) | celebrate being caught up | W4 | keep — **R7 landed (`tsk-remote-papaya-folds`)**: the card names W4's exit as an action ('Browse for something new' → `#/browse`), pinned by unit + e2e + the empty-state-action gate |
| **Browse — search home** | `#/browse` | the front door: search every installed catalog at once, recents + category chips idle | W2 | keep |
| **Browse — search home** — scope selector | `#/browse` | All sites / Preferred / Choose sites… + **Manage sites** affordance | W2, W3 | keep (R2 landed) |
| **Browse — search home** — excluded/warning chips | `#/browse?q=…` | the union's honest report: who answered, who failed, who was skipped — **every exclusion carries its remedy** | W2, W3 | keep (R1 landed) |
| **Browse — site picker** | `#/browse?sites=1` | the site-first list: name-deduped rows grouped by category, preferred floated | W2, W3 | keep (R3 landed) — a scoped picker that LINKS to the registry, never a second management UI |
| **Browse — per-site catalog** | `#/browse?site=<id>` / `?catalog=` | one site's local catalog grid, filters, auto-provision on first visit | W2 | keep |
| **Browse — per-site catalog** — empty states | `#/browse?site=…` | zero entries / no list available | W2 | keep — **R7 landed (`tsk-remote-papaya-folds`)**: zero-entries names ONE adaptive action ('Search all sites' carrying the query → the union view, 'Clear filters', or 'Choose another site'); no-list carries 'Choose another site' → the picker |
| **Browse — all-sites union search** | `#/browse?allsites=1` | the union over every installed catalog, one grid | W2 | keep (R1 landed on its empty state) |
| **Manga detail** | `#/manga?module=&url=` | info, chapters, Follow, enqueue; Files section | W2, W6 | keep |
| **Attention (triage)** | `#/attention` | what needs me: failed downloads grouped by cause, paced retry | W5 | keep — I4 resolved: keeps its destination (the badge-driven hop is earned) |
| **Downloads** | `#/downloads` | the job queue, bulk controls — ONE destination, two segments: Queue (`#/downloads`) + Library (`#/library`) | W5, W6 | keep |
| **Favorites** | `#/favorites` | the followed-series grid, transfer, new-chapters sheet | W2, W6 | keep |
| **Library** | `#/library` | finished archives, rescan, orphans, missing files | W6 | keep — the Downloads destination's Library segment (I4 resolution); `#/library` deep links unchanged |
| **Settings — Sites** (the sites registry) | `#/settings?section=websites` | **THE canonical site-management surface**: enable/configure/resync/check every module, catalog-state facet, row-level Install | W3, W7 | keep (promoted; R3/R4/R5 landed) — **I1 label landed** (nav chip + headings say Sites; URL id stays `websites`); **I3 mirror affordance landed** (`tsk-verdant-henna-pearls`): same-name rows carry the pickers' ×N (registry-wide count), per-module rows and controls intact |
| **Settings — Favorites** (check cadence) | `#/settings?section=favorites` | scheduled-check interval + check-at-startup | W7 | keep |
| **Settings — API token** | `#/settings?section=api-token` | the \*arr-style script key: view, rotate | W7 | keep |
| **Settings — Accounts** | `#/settings?section=accounts` | per-site credentials (cookies) | W7 | keep |
| **Settings — Import from FMD2** | `#/settings?section=import` (hidden, deep-linkable; inside the Favorites block) | the desktop-migration card | W8 | keep — hidden from the nav chips on purpose (a destination, not a section you browse) |
| **Settings — Proxy / Performance / Retention / Filename policy / Output / Diagnostics / About** | `#/settings?section=…` | deployment-level preferences | W7 | keep |
| **Settings — webhook** | `#/settings?section=webhook` | webhook url/secret + test-send (events carried on save, never reset) | W7 | keep — **landed (`tsk-weathered-marsh-generates`)**: the ONE form (WebhookNotifyForm) mounts BOTH here (its permanent home, a visible section chip) and embedded in the flow's step 3; before this, webhook config was API-only on main |
| **Onboarding welcome flow** | `#/inbox?welcome=1&step=sites\|files\|notify` | the guided first-run subset | W1 | keep — **landed (`tsk-weathered-marsh-generates`)**: the archived lane (1bcc24b) merged onto main as a content-carry, its picker rows REPLACED by the shared SiteRow + row-level Install (I3/R4), its installer riding the ONE install-progress experience (R6's seam, install-progress.tsx); URL-truth steps and the one-way completion flag intact |

Notes on the two formerly-not-on-main rows: the branch `archive/sibling-2da16f4` held the complete flow (welcome card on the inbox empty state, the URL-truth steps, the starter-set installer, the files peek, the embedded webhook form) and was never an ancestor of main, v0.4.0, or v0.4.1 — the v0.4.0 release-notes bullet described code the tag did not carry (the bullet 727a635 called smuggled reappeared in 9830f16). **RESOLVED (`tsk-weathered-marsh-generates`)**: the lane is merged onto main as a content-carry (a literal merge commit was impossible in this shared dirty worktree and the branch's other two commits had already landed as cherry-picks — the carry resolves in favor of the closeout's shared surfaces; the branch ref and 1bcc24b remain the provenance record). Main now carries the flow, the webhook settings UI, and the v0.4.0 release-notes claim is no longer ahead of the code (the flow rides [Unreleased] for the next release).

---

## B. The canonical workflows

Ordered page sequences. Each names its trigger and its happy path; a happy path longer than three steps is a defect.

**W1 — first-run** *(trigger: fresh install, empty data dir)*
On main today: Bootstrap banner (module/catalog sync runs) → `#/inbox` (empty) or `#/browse` → type a query → the excluded row reports "N sites skipped — no local catalog installed" with **[Install site catalogs]** → `#/settings?section=websites&catalog=missing&from=…` → Install on the row(s) → auto-RETURN to the search, site answering → pick a result → `#/manga` → Follow.
*(The guided subset — welcome card, starter set, files peek, webhook step — landed (`tsk-weathered-marsh-generates`); it remains this workflow with hand-holding, never a separate UX — I7 holds: the flow's site rows ARE the shared SiteRow, installs run through the ONE install action, and the webhook step embeds the Settings form.)*

**W2 — follow a series** *(trigger: "I want to read X")*
`#/browse` → type (or paste a URL in Add-by-URL, or ⌘K, or `?sites=1` → pick a site) → union results → facet chip or row → `#/manga` → **Follow** (seed preferred) → it starts answering in the inbox.

**W3 — enable a site** *(trigger: "this site isn't answering my search" — THE fixed dead end)*
Search anywhere (`#/browse`, `#/browse?allsites=1`) → the excluded row carries **[Install site catalogs]** → `#/settings?section=websites&catalog=missing&from=<origin>` (banner states the job; Return link always present) → row-level **Install catalog** → the visit **returns you to your origin** with the site now participating (queries invalidated so the return sees it answering).
Alternate entries, same surface: scope selector **Manage sites** (R2), picker **Manage sites** (I3), Settings → Websites → *No catalog yet* facet, per-site excluded chip (pre-searched to the site's name), transfer dialog's no-catalog reason.

**W4 — daily use** *(trigger: open the app)*
`#/inbox` → scan the feed → per-row **Seen** or **Caught up** → done (exit: Browse when you want something new).

**W5 — download triage** *(trigger: badge on Attention/Downloads)*
`#/attention` → failure group → **Retry** (paced per group) — or `#/downloads` → filter/act on jobs → clear.

**W6 — library & file management** *(trigger: "where are my files / is anything broken?")*
`#/favorites` → row → `#/manga` → Files section (per-series file state) — or `#/library` → rescan / orphans / missing-file views.

**W7 — settings** *(trigger: a preference change — never a workflow requirement: I5)*
`#/settings` → the section (token, cadence, accounts, output, proxy, …) → change → saved. Site management lives in **Websites** (W3's surface).

**W8 — migrate from desktop FMD2** *(trigger: "I have FMD2 on my PC")*
`#/settings?section=import` (deep-linked from the onboarding escape hatch, or the section anchor; a bare `#/settings#import` is not a route and lands on the Inbox) → **Import from FMD2** card → import favorites → they land in `#/favorites` and start answering.

---

## C. The invariants

Numbered, terse, enforceable. A surface that violates one is a defect or a filed finding — never silent.

- **I1 — one concept, one word.** User-facing copy says *site* (never website/module/source), *catalog*, *follow*, *download*. **RESOLVED (`tsk-pallid-lumber-plumbs`): the sweep landed** — Settings nav chip/heading say "Sites", the module-search placeholder/no-match line say "sites", Attention's registry link says "Sites", and the residual aria-label/tooltip leaks (favorites "Website" column, transfer dialog, capability badges, proxy copy, mirror counts, empty states, sync toasts) say *site*. **Enforced by test:** `web/test/site-vocabulary-gate.test.ts` walks the `web/src` AST for user-visible text only (comments, code identifiers, testids, URL ids and API paths are invisible to it by construction) and fails on any `website`/`module`/`source` word — with a reviewed allowlist for the genuinely technical strings (the `?section=websites` URL id, the `%WEBSITE%` filename token, the FMD2 export field names, `modules.json`, "source of truth"). **Extended (story 29, `tsk-visioned-sturgeon-supports`) to I1's other pairs:** the same AST walk fails on *Add to favorites* / *In favorites* / *Remove favorite* (say **Follow** / **Following** / **Unfollow**; *Favorites* stays the destination's name), *Enqueue* (say **Download**) and *H-Sites* / *H / adult* (say **Adult**), and on any raw `.category` rendered into copy — every category goes through `categoryLabel`, which reads FMD2's two adult ids (`H-Sites`, `Adult`) as one **Adult**.
- **I2 — no dead ends.** Every exclusion carries its remedy as an action. **Enforced by test:** `web/test/exclusion-remedy-gate.test.ts` walks the `web/src` AST for user-visible exclusion text and fails on any file lacking the remedy vocabulary — the v0.4.1 defect made structurally impossible.
- **I3 — one site-management surface.** Settings → Websites is THE registry (promoted, not duplicated). Every other site list is a scoped picker that LINKS to it (scope selector, site picker, the onboarding picker — landed, its rows ARE the shared SiteRow). **RESOLVED (`tsk-verdant-henna-pearls`): the registry's mirror-group signal landed** — same-name rows keep their per-module granularity (enable/configure/resync/install stay per-row) and every one of them carries the pickers' ×N annotation, counted over the FULL registry (a facet never rewrites a site's mirror count; no URL vocabulary touched).
- **I4 — nav mirrors the workflows.** ≤6 primary destinations. **RESOLVED (owner decision, `tsk-surging-deckhand-recants`): consolidation (A) — Library folds under Downloads as a segmented view.** The pipe's two oversight surfaces are one destination: what is moving (Queue, `#/downloads`) and what landed (Library, `#/library`); W5 and W6 both stay one hop deep and `#/library` deep links are unchanged. Attention keeps its destination — the badge-driven hop is earned (folding what-failed under what-arrived would bury failure signals behind the inbox's arrival badge). The set: **Inbox · Browse · Favorites · Downloads · Attention · Settings**, pinned by `web/test/primary-nav.test.tsx` (count + set + palette/bottom-bar agreement) and the a11y/touch-audit cycle specs (exactly six rendered tabs on both form factors).
- **I5 — no Settings in a workflow unless it is a preference change.** W3 is the audit: enabling a site rides the hand-off (a link into the registry, not a Settings detour the user must know).
- **I6 — every page states its job in the first viewport.** Title + one line (the PageHeader contract); the hand-off banner states its job AND its exit ("You return to search when the installs finish").
- **I7 — onboarding is a guided subset, never a separate UX.** The welcome flow walks W1's steps through the same surfaces and vocabulary. **landed (`tsk-weathered-marsh-generates`)**: the flow's picker renders the SHARED SiteRow + row-level Install (I3/R4), its installs ride the ONE install-progress experience (R6's seam), and its webhook step embeds the SAME form that has its permanent Settings home — no bespoke UX vocabulary anywhere in the flow.

---

## D. Requirements map (R1–R7)

| # | Requirement (testable) | Satisfied by | Status |
|---|---|---|---|
| **R1** | The search-excluded summary/chips link DIRECTLY to the site-install surface filtered to installable sites, action labeled "Install site catalogs" | `UnionExcludedChips` (summary row, per-site chips, disclosure rows) + the no-results empty states (`SearchHomePage`, `AllSitesSearchPage`) + the transfer dialog's no-catalog reason → `InstallCatalogsHandoff` → `#/settings?section=websites&catalog=missing&from=<hash>` | **landed** — unit `site-install-handoff.test.tsx`, e2e `site-install-handoff.spec.ts`, grep-gate `exclusion-remedy-gate.test.ts` |
| **R2** | The scope selector exposes a "Manage sites" affordance linking to the same surface | `ScopeSelector` **Manage sites** (`scope-manage-sites`) → `siteManagementQuery({from})`; the site picker carries the same affordance (`picker-manage-sites`) | **landed** |
| **R3** | Settings registry and every picker present the SAME rows, deduped by name, same chips — one component | `SiteRow` is the one row component (settings `ModuleRow`, picker, scope specific-list); name-dedupe `dedupeModulesByName` (preferred → `prefer`-promoted → first-seen representative, ×N annotation) on pickers; same chips (`CatalogStateChip`, `AvailabilityChip`, `CapabilityBadges`, known-broken) everywhere | **landed** — the registry keeps per-mirror management granularity deliberately; its mirror-group affordance (×N on every same-name row, `mirrorCountsByName` over the full registry) landed (`tsk-verdant-henna-pearls`) |
| **R4** | Any surface reporting a site's catalog state carries the row-level "Install catalog" action | `SiteRow` renders `InstallCatalogButton`/`InstallCatalogCore` wherever `!catalogInstalled` (registry, picker, scope list); page-level mutation on whole-registry surfaces (the CheckSiteButton perf precedent), per-button on pickers | **landed** — unit + e2e |
| **R5** | Installing from any surface returns the user to their origin with the site active | `from` rides every settings URL write (never stranded by facet hops); the settings page tracks started installs, auto-returns when all settle ok, manual **Return** always present; origin queries invalidated on install so the return sees the site answering | **landed** — pinned by e2e (desktop + mobile): round trip + manual exit |
| **R6** | Install progress feedback identical everywhere | `install-progress.tsx` (ONE copy table, WS phase vocabulary, REST settle) is the shared experience on EVERY surface that starts a catalog install: the row-level action (`InstallCatalogCore` — registry, picker, scope list, onboarding), the Settings registry's re-sync sibling, and the site-browse auto-provision (the bespoke `ProvisionToast`/"Preparing <site>…" family is DELETED). Grep-gated: `web/test/install-progress-gate.test.ts` (AST walk — no install-progress copy outside the shared module) + the cross-surface e2e parity spec `web/e2e/install-progress-parity.spec.ts` (settings hand-off and onboarding installer, identical strings, desktop + mobile) | **landed** — `tsk-obscure-drifter-orders` |
| **R7** | Every empty state names the next workflow action | Search-family empty states, downloads, favorites, library name their actions; the three filed states each name ONE adaptive action — per-site zero-entries ('Search all sites' carrying the query / 'Clear filters' / 'Choose another site'), no-list ('Choose another site' → the picker), inbox caught-up ('Browse for something new' → `#/browse`) | **landed** — `tsk-remote-papaya-folds`; hard-gated by `web/test/empty-state-action-gate.test.ts` (a NEW actionless empty state in the watched families fails a test, not a review) |

---

## E. P1/P2 findings (each with its filed story)

| ID | Sev | Finding | Story |
|---|---|---|---|
| F-1 | P1 | The archived first-run lane (onboarding welcome flow + webhook settings UI, `archive/sibling-2da16f4`) never merged — v0.4.0's notes describe code main doesn't carry; webhook config is API-only on main | `tsk-weathered-marsh-generates` — **resolved** (content-carry merge; see §A rows + the notes above) |
| F-2 | P1 | Install progress feedback diverges on the onboarding installer and the site-browse auto-provision path (R6) | `tsk-obscure-drifter-orders` — **resolved** (R6 landed: every install surface rides `install-progress.tsx`; see the R6 row) |
| F-3 | P1 | 7 primary destinations vs the I4 ≤6 invariant — an owner IA decision (fold Library under Downloads / Attention under Inbox / amend) | `tsk-surging-deckhand-recants` — **resolved** (fold Library under Downloads; see §C I4) |
| F-4 | P1 | The Settings sites registry renders ~454 per-module rows with no mirror-group signal — same-name mirrors read as unrelated rows (the pickers collapse them, ×N) | `tsk-verdant-henna-pearls` — **resolved** (registry ×N group signal; see §C I3) |
| F-5 | P2 | I1 vocabulary leaks: "Websites" nav chip, "Search modules…", "No modules match the filters", Attention's "Websites registry" link copy | `tsk-pallid-lumber-plumbs` — **resolved** (sweep + the `site-vocabulary-gate.test.ts` hard gate) |
| F-6 | P2 | Three actionless empty states: Browse zero-entries, Browse no-list-available, inbox caught-up (R7) | `tsk-remote-papaya-folds` — **resolved** (one named next action per state, `empty-state-action-gate.test.ts` hard gate; see §D R7) |

Audit-era findings (the `docs/UX-AUDIT.md` §10 lists) are NOT re-filed here: the favorites P0s/P1s landed with the favorites UX rebuild (f4b0ed8) and the P1/P2 remediation lanes (junior-pulley-verifies, punctual-raspberry-scores and successors — the `[UX-AUDIT …]` tags in the tree are their landings).

---

## How this is enforced

- **I2** is a hard gate: `web/test/exclusion-remedy-gate.test.ts` (AST walk, comments invisible by construction).
- **R7** is a hard gate: `web/test/empty-state-action-gate.test.ts` (the exclusion gate's AST method, structural per empty-state unit): every `<EmptyState>` element or hand-rolled card in the watched families (zero results / no-list / caught-up) must carry an action — the `action` prop, a Button, an anchor, or the shared install hand-off — within its own body. A NEW actionless empty state in these families fails the test, not a review.
- **I1** is a hard gate: `web/test/site-vocabulary-gate.test.ts` (AST walk, visible strings only — comments, identifiers, testids, URL ids and API paths invisible; reviewed allowlist for the technical strings).
- **W3** is pinned end-to-end: `web/e2e/site-install-handoff.spec.ts` runs under BOTH playwright projects — the round trip (exclusion → hand-off → filtered view → install → return, site answering) and the manual exit (Return without installing, the exclusion still honestly reported).
- **R3/R5 units**: `web/test/site-management.test.ts` (URL vocabulary, origin labels, the dedupe representative rules) and `web/test/site-install-handoff.test.tsx` (R1 chip/hand-off/empty-state, the banner + filtered view + install-and-return + failed-install-stays semantics, plain-visit no-banner, R2's Manage-sites navigation, the specific-list's shared chips + row-level install). The `from`-rides-every-URL-write behavior (facet hops never strand the return) is implemented in `SettingsPage.queryWith` and exercised end-to-end by the e2e round trip.
