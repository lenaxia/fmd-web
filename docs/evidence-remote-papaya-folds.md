# Evidence — the last three actionless empty states carry their next-workflow actions (R7)

**Story:** tsk-remote-papaya-folds — UX-WORKFLOWS R7 follow-up (filed from
the `tsk-verdant-crown-rushes` closeout, F-6): the search-family empty
states landed with their remedy actions ('Install site catalogs' /
'Clear search'; downloads/favorites/library already name theirs), but
three states remained dead-end-ish — Browse per-site 'No entries'
(prose only), Browse 'No list available for this site' (no exit), and
the inbox's caught-up celebration (no next workflow).
**Date:** 2026-12-04 · **Stage:** in_progress → in_review

## Summary

Each of the three states now carries exactly ONE named next-workflow
ACTION — the same remedy-link idiom the exclusion row uses (an action,
never prose alone). No layout changes beyond the empty-state bodies:

- **Browse zero-entries** (`#/browse?site=…`, the catalog answered
  zero) — the action ADAPTS to what was narrowing, exactly one action
  rendered at a time:
  - a typed query → **'Search all sites'** — widen scope: the
    all-sites union search CARRYING the query
    (`#/browse?allsites=1&q=…`, FMD2 cbSearchFromAllSites parity —
    the same navigation the All sites toggle performs);
  - filters without a query → **'Clear filters'** (the filter
    panel's own reset semantics — `EMPTY_FILTERS` pushed, the site
    context preserved);
  - a bare zero → **'Choose another site'** (the picker,
    `#/browse?sites=1` — the site-first workflow's continuation).
- **Browse no-list** ('No list available for this site' — a module
  without a ready-made list and without directory capability) —
  **'Choose another site'** → the picker: the dead end names its exit
  as a button, the charter's "link back to the picker" remedy.
- **Inbox caught-up** (`#/inbox` empty new-view) — **'Browse for
  something new'** → `#/browse`, W4's documented exit ("exit: Browse
  when you want something new"), rendered as a plain `<a>` in the
  card body (URL-as-truth, shareable, the ViewTabs' own link idiom;
  `min-h-touch-target` sizing).

## The change (files this story owns)

- `web/src/pages/BrowsePage.tsx` — the two browse states' bodies:
  the zero-entries `EmptyState` gains an adaptive `action` prop
  (three ghost buttons, mutually exclusive); the no-list `EmptyState`
  gains the 'Choose another site' outline action. Icons reuse the
  page's existing vocabulary (`Search` widen, `RotateCcw` reset,
  `Undo2` change-site — the header button's own icon).
- `web/src/pages/InboxPage.tsx` — `CaughtUpEmpty` gains the
  'Browse for something new' anchor (`data-testid="inbox-empty-browse"`).
- `web/test/empty-state-action-gate.test.ts` — **the R7 hard gate**
  (new; see criterion 2 below).
- `web/test/browse-empty-state.test.tsx` — the zero-entries unit
  coverage (new).
- `web/test/browse-provision.test.tsx` — the no-list test extended
  with the action click-through.
- `web/test/inbox-page.test.tsx` — the caught-up test extended with
  the link assertion.
- `web/e2e/onboarding.spec.ts` — the e2e pin on the caught-up card's
  action (both playwright projects).
- `docs/UX-WORKFLOWS.md` — §A rows (inbox caught-up, per-site empty
  states) → landed; §D R7 → landed; §E F-6 → resolved; "How this is
  enforced" gains the R7 gate bullet.
- `CHANGELOG.md` — Unreleased entry.

## Acceptance criteria → evidence

1. **Each of the three states renders a next-workflow ACTION
   (link or button) alongside its prose — verified by unit or e2e
   assertion on the rendered action.**
   - Zero-entries, all three branches: `web/test/browse-empty-state.test.tsx`
     (3 tests) — asserts the action button BY ROLE AND NAME
     ('Search all sites' / 'Clear filters' / 'Choose another site'),
     asserts exactly-one-action (the other branches' labels are
     null), and clicks through to the navigation:
     `#/browse?allsites=1&q=nomatch` (query carried),
     `#/browse?site=<id>` (filters cleared, site kept),
     `#/browse?sites=1` (picker).
   - No-list: `web/test/browse-provision.test.tsx` — the FMD2-DB 404
     non-capable test now also clicks 'Choose another site' and
     asserts `#/browse?sites=1`.
   - Caught-up: `web/test/inbox-page.test.tsx` — the caught-up test
     asserts `getByRole('link', { name: /browse for something new/i })`
     with `href="#/browse"`; plus e2e `web/e2e/onboarding.spec.ts`
     (both desktop and mobile projects, green):
     `inbox-empty-browse` visible with the href and label.

2. **The exclusion-remedy-gate pattern extended (or a sibling gate
   added) so a NEW actionless empty state in these families fails a
   test, not a review.**
   `web/test/empty-state-action-gate.test.ts` — a sibling of the
   exclusion-remedy gate, same AST discipline (comments are syntax
   trivia, invisible by construction), structural per UNIT this time:
   - it walks web/src for every `<EmptyState>` JSX element whose
     user-visible strings match a watched family (zero results
     'No entries' — pinning the earlier search-family states too,
     no-list, caught-up) and for every HAND-ROLLED empty-state card
     (a JSX element with a direct h1–h4 heading child matching the
     family — the inbox card is hand-rolled, not EmptyState);
   - each watched unit must carry an action WITHIN its own body: the
     EmptyState `action` prop, or an interactive descendant (Button,
     anchor, the shared install hand-off components). File-level
     action vocabulary would pass trivially (BrowsePage renders
     Retry/Cancel elsewhere) — the per-unit subtree walk is what
     makes the gate real;
   - a second test pins the watched surfaces (BrowsePage carries
     both browse families' visible vocabulary, InboxPage the
     caught-up heading) so the gate cannot pass vacuously when a
     file moves or its copy is reworded past the vocabulary.
   **Negative-tested both detection legs** (temporarily stripped, run,
   restored — each FAILS the gate, restored state passes): removing
   the caught-up card's link fails the hand-rolled-heading leg;
   stripping the zero-entries `action` prop fails the
   EmptyState-element leg.

3. **Gates green via /workspace/fmd-web/node_modules/.bin (npx
   broken): web tsc, eslint, affected vitest + e2e; visual regen
   only if a shot page's empty state is part of a fixture.**
   - `node_modules/.bin/tsc -b tsconfig.json` — clean (exit 0).
   - `node_modules/.bin/eslint` over all six changed code files —
     clean.
   - vitest: the full web workspace suite — **58 files / 425 tests
     passed** (includes the new gate 2/2, the new zero-entries 3/3,
     browse-provision 7/7, inbox-page 8/8, exclusion-remedy-gate,
     site-vocabulary-gate, install-progress-gate, user-visible-strings
     — all green together).
   - e2e (playwright against the repo-root vite server started
     directly via `web/node_modules/.bin/vite`; `reuseExistingServer`
     covered the broken-`npx vite` webServer command): the affected
     specs `onboarding arrival-experience a11y browse-list-polish
     smoke` — **29 passed, 9 skipped** (mobile-project skips for
     specs outside its testMatch) across the desktop + mobile
     projects; the onboarding spec re-run green after adding the
     caught-up action assertions (4/4, both projects).
   - visual: **no regen** — no shot page renders a changed empty
     state (the visual matrix shoots browse's ENTRIES view with
     fixture data; the inbox is not shot at all). Confirmed
     empirically: the browse dark/light desktop shots re-run clean
     against the committed fixtures (`--grep "browse matches"` —
     2 passed, zero diff).

## Notes and non-changes

- The inbox ARCHIVE empty state ('Nothing in the archive.') stays
  prose-only: it is outside the charter's three families (only the
  caught-up state was filed, F-6) and the gate's vocabulary is
  scoped to the filed families — no scope creep.
- 'This site is unavailable' (known-broken) and 'No manga selected'
  (deep-link guard) also remain un-watched: neither is a workflow
  dead end (the broken state's remedy is upstream, the guard's is
  the URL).
- The zero-entries action never renders MORE than one action, and
  never renders prose-only: the three branches are exhaustive over
  (q, filtering).
- `docs/UX-WORKFLOWS.md` remains the contract: R7 now reads
  **landed** with its evidence chain, and "How this is enforced"
  carries the new hard-gate bullet alongside I1/I2.

## Landing

The reviewed work sat UNCOMMITTED in the shared worktree (the verdict's
explicit deferral — landing is the lane-sweep's act); landed as
hunk-scoped commit on main. The worktree carries the sibling lanes'
interleaved uncommitted work in the SAME files (R6
`tsk-obscure-drifter-orders`, I1 `tsk-pallid-lumber-plumbs`, I3
`tsk-verdant-henna-pearls`), so the commit stages ONLY this story's
hunks and rows (the 727a635 un-smuggle discipline): BrowsePage.tsx and
browse-provision.test.tsx take the R7 hunks (not R6's install-progress
changes), UX-WORKFLOWS.md takes the R7/F-6 rows + the R7 gate bullet
(not the I1/I3/R6 rows), CHANGELOG.md takes this entry alone — every
sibling change left untouched in the tree for its own lane's landing.

Gates re-run at landing (npx broken — node_modules/.bin throughout):

- Working tree (the full current state): `tsc -b` exit 0; eslint over
  the story's seven code files exit 0; `vitest run web/test` — 58
  files / 425 tests, exit 0; the affected e2e specs (onboarding,
  arrival-experience, a11y, browse-list-polish, smoke; desktop +
  mobile) 29 passed / 9 skipped, exit 0; the browse visual shots
  re-run 2/2 zero-diff.
- The COMMIT state itself (HEAD + this story's changes only, verified
  in a detached worktree): `tsc -b` exit 0; `vitest run web/test` —
  55 files / 416 tests, exit 0 (the 3-file/9-test delta vs the
  working tree is exactly the sibling lanes' untracked gate files).
