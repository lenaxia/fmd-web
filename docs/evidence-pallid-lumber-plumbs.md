# Evidence — tsk-pallid-lumber-plumbs (I1: one concept one word — 'site' in all user-facing copy)

Story: sweep `web/src` user-visible copy to the contract word **site** (never website/module/source —
`docs/UX-WORKFLOWS.md` §C I1, finding F-5), update the affected spec text assertions, regenerate the
affected visual baselines, and gate it structurally. Same-worktree lane coordination: landed
concurrently with the I3 (`tsk-verdant-henna-pearls`), I4 (`tsk-surging-deckhand-recants`) and R6
(`tsk-obscure-drifter-orders`) lanes; all in-flight coordination is disclosed inline below.

## The sweep (source)

| Surface | Before → After |
|---|---|
| Settings section nav chip + registry heading | `Websites` / `Websites (N)` → `Sites` / `Sites (N)` (URL id `?section=websites`, `SITE_MANAGEMENT_SECTION` and every `settings-section-websites` anchor **byte-stable** — URL ids are API, not copy) |
| Module-facets search | aria-label `Search modules by name or category` + placeholder `Search modules…` → `Search sites …` |
| Settings no-match | `No modules match the filters` / `No module name, id or category…` → `No sites match…` / `No site name…` |
| Settings page description, loading, empty, sync buttons/toasts | `Module registry…`, `Loading modules…`, `No modules registered yet`, `Run/Sync/Syncing module(s)…`, `Module sync complete: N modules` → the *site* forms (`Site sync complete: N sites`) |
| Site picker empty state | `No site modules registered yet` / `first-run module sync` → `No sites registered yet` / `first-run site sync` |
| AttentionPage dead-site cross-link | `Availability in the registry` → `Availability in the Sites registry` (href `#/settings?section=websites` untouched, pinned by test) |
| Favorites columns | header + cell tooltip `Website` / `Website: X` → `Site` / `Site: X` (CSS class `favorite-col-website`, prop names untouched) |
| Transfer dialog + favorites menu | `Transfer website:` / `Target website` / `select a website…` → `Transfer site:` / `Target site` / `select a site…` |
| Capability badges tooltips | `Module requires/shells out/carries/supports…` → `Site …`; directory tooltip reworded (`this site can list its titles directly from its own pages…`) |
| Proxy copy | `browser-dependent modules`, `every module… per-module overrides`, `Modules use the global config…` → the *site* forms |
| Mirror counts (SiteRow + UnionSearchChips) | `N mirror modules share this name` → `N mirror sites share this name` |
| Entry metadata popover | label `Website` → `Site` (`data-metadata-field="Website"` test hook untouched) |
| Paste-URL guidance | `a site fmd-web has a module for` → `a supported site` |
| Import favorites row error | `website not installed` → `site not installed` (the FMD2 export *field name* `website` in the format description and `raw['website']` are contract, kept) |
| Save-to placeholder | `library/<website>/<manga>` → `library/<site>/<manga>` |
| Manga empty state / search-home teaching copy / AccountsSection / index.ts route title | `site module id` → `site id`; `the website it came from` → `the site it came from`; `No enabled module declares…` → `No enabled site…`; route title says `site registry` |

## The gate (AC 1) — `web/test/site-vocabulary-gate.test.ts`

The exclusion-remedy-gate pattern, sharpened with context so only USER-VISIBLE strings are scanned:
an AST walk of `web/src` collecting JSX text + string/template spans, while comments (syntax trivia),
import specifiers, element-access keys (`raw['website']`), literal-type members, machine JSX attributes
(`className`/`id`/`data-*`/`testId`/non-text `aria-*`/…), machine object keys (`id`/`queryKey`/`kind`/
`section`/…) and URL/API vocabulary (`#/…`, `/api/…`, schemes) are invisible by construction.
Flags any `website|module|source` word (word-boundary, case-insensitive) in the visible set, minus the
**reviewed allowlist** (each with its justification, in the gate file):

- `^websites$` — the Settings section URL id (URL-as-truth, byte-stable per AC 3)
- `%WEBSITE%` — the FMD2 filename-template token (server contract users type)
- `FMD2 export field names` — the literal FMD2 favorites-export JSON field names (`moduleid`/`website`/`link`/`title`)
- `modules\.json` — literal FMD2 data-dir file names in the import card copy
- `source\s+of\s+truth` — the data-authority idiom, not the site concept

The second test pins the audit findings (the nav chip reads `Sites`, the search aria-label says sites,
the no-match line, AttentionPage's `Sites registry` link) — so a regression fails by name.

## URL/query vocabulary byte-stability (AC 3)

`git diff` over web/src, web/test, web/e2e shows **zero** changes to `section=websites`,
`section: 'websites'`, `SITE_MANAGEMENT_SECTION`, `?module=`, `route.query['module']`, `/api/modules*`,
`moduleid`/`moduleId` fields, testids and CSS classes. URL-asserting specs pass (attention-page:
`href #/settings?section=websites`; site-management unit suite: the URL vocabulary pins; settings-parity
wayfinding: `section=diagnostics` URL anchoring; site-install-handoff: `section=websites&catalog=missing`).

## Specs updated (AC 4)

Unit: browse-list-polish (popover label), capability-badges (directory tooltip + list label),
site-picker, settings-bootstrap (bootstrap empty-state copy ×10), all-sites-search (badge titles),
proxy-settings (override + list labels ×6), favorites-page (column header), paste-url-add (alert),
attention-page (registry-link copy pin ADDED). E2e: settings-parity (search label, no-match, heading
`^Sites \(`), mobile-parity (search label, bulk aria-labels), favorites-parity (`Site` header,
exact-match for the site-name substring collisions), smoke (list name), search-home + all-sites-search
(badge titles), bootstrap-watch, paste-url-add, touch-audit (Transfer site dialog), perf + perf-mobile
(list name + `Sites (1000)` heading).
`perf-helpers.ts` `revealContainer` hardened: `window.scrollTo(bottom)` overshot the grown Settings
page leaving the hover point off-screen (every wheel a no-op) — now `scrollIntoView({block:'center'})`,
layout-independent; desktop perf green again.

## Visual baselines (AC 4)

Settings + favorites fixtures re-shot via the reviewed-update flow (`e2e:visual --update-snapshots
--grep "(settings|favorites)"`) — byte-identical to the committed fixtures (the converged tree's
I4 regen at 80c4544 already embedded this sweep's copy + the R6/I3/I4 changes). Full gate:
**32/32 byte-exact** (`playwright.visual.config.ts`, maxDiffPixels 0).

## Gates (via node_modules/.bin, the shared tree's converged state)

- `tsc -b tsconfig.json` — **exit 0**
- `eslint web/src web/test web/e2e` — **0 errors** (1 cosmetic warning in the R6 lane's in-flight
  `install-progress.test.tsx` — an unused eslint-disable directive, their file)
- `vitest run web/test` — **55 files / 417 tests, all green** (includes the new gate)
- Visual: **32/32 byte-exact**
- e2e (copy-affected specs): settings-parity (module-search, no-match, wayfinding, registry-first),
  favorites-parity, smoke, touch-audit, mobile-parity, search-home, all-sites-search, bootstrap-watch,
  paste-url-add, perf (desktop) — **green**

### Known reds NOT from this sweep (disclosed, same-worktree coordination)

- `settings-parity` "per-site Re-sync catalog" (1) + `site-picker-smoke` (2): assert the OLD
  provision/resync toast copy (`Preparing NoCatalogSite…`, `FixtureSite catalog sync updated`) that the
  R6 lane's committed install-progress unification renamed — R6's spec updates were declared in-flight
  ("tests + e2e + parity-spec only") at close of this story.
- `perf-mobile` "Settings site list @390": a COMMITTED layout regression from the converged SiteRow
  composition (predates this story — the row's trailing 3-button cluster plus `site-name min-w-0 flex-1`
  (flex-basis 0, never wraps) squeezes the name to **width 0** at 390px, so the row's name is
  invisible and `toBeVisible` fails; diagnosis instrumented via elementFromPoint/computed-style dump).
  Filed for the SiteRow-owning surface; this sweep's strings have zero layout effect (title/aria text).

## Docs

`docs/UX-WORKFLOWS.md` — I1 marked RESOLVED + enforced (the I2-style hard-gate entry), F-5 resolved,
page-inventory row relabeled; `CHANGELOG.md` — the Unreleased entry for the sweep + gate.
