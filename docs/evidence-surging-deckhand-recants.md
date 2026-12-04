# Evidence — Primary nav consolidated to six destinations (I4) [surging-deckhand-recants]

Story: `tsk-surging-deckhand-recants` (epic "Gap Closure — post-audit",
project FMD-Web Implementation). Charter: UX-WORKFLOWS.md I4 — the app
shipped SEVEN primary destinations (Inbox, Browse, Favorites, Downloads,
Attention, Library, Settings — App.tsx `NAV_TABS` + `BottomTabNav`)
against the invariant's ≤6; decide the consolidation (an owner IA
decision), implement it across the shell surfaces, and pin it.

## The owner decision (AC1) — consolidation (A): Library folds under Downloads

**Decided: (A) — Library folds under Downloads as a segmented view.**
Recorded in `docs/UX-WORKFLOWS.md` (§A App-shell/Attention/Downloads/
Library rows, §C I4, §E F-3) and here.

Reasoning, against the audit's two viable options:

- **(A) Library under Downloads** — the PIPE's two oversight surfaces
  are ONE destination: *what is moving* (the job queue) and *what
  landed* (the packed archives). Both are "go look at the pipe"
  moments (W5/W6); neither is a daily-loop surface. Folding them keeps
  the nav's daily loop (Inbox, Browse, Favorites) intact and costs one
  tap only on the least-tapped surface of the seven.
- **(B) Attention under Inbox** — rejected. Attention/TRIAGE already
  earned its badge-driven hop: failures arrive on a distinct trigger
  (a failed download) and their remedy surface must not be buried
  behind the inbox's arrival semantics — the inbox badge means "new
  chapters", and folding what-failed under what-arrived would hide
  failure signals behind a badge users read as good news. The audit
  itself leaned (A) for exactly this reason.
- **Amending the invariant** — rejected; ≤6 mirrors W1–W8 with room
  for exactly the six canonical surfaces, and the seventh was an
  accumulation (the inbox + triage lanes both added tabs), not a
  designed set.

W5 (triage) and W6 (library) both stay ONE HOP deep: Attention remains
a destination; the library is the Downloads destination's second
segment. `#/library` deep links are unchanged (the route, the
USER-GUIDE anchor, the Attention empty-state link, the e2e flows).

The set: **Inbox · Browse · Favorites · Downloads · Attention ·
Settings**.

## What landed

**Web — the six-destination shell:**

- `web/src/App.tsx` — `NAV_TABS` drops the `library` entry (7→6) and
  is now EXPORTED (the unit pin imports it); `BOTTOM_NAV_DESTINATIONS`
  derives from it as before and is exported too. The module-level
  nav-sync invariant gained a `> 6` throw and a `SECONDARY_ROUTES`
  declaration (`manga` detail + `library` segment): every route is
  either a primary destination or a declared secondary surface — the
  guard still fires on any router/nav drift, and now also on a silent
  seventh tab.
- `web/src/components/downloads/DownloadsViewTabs.tsx` (new) — the
  segmented control both pipe pages mount: Queue (`#/downloads`) and
  Library (`#/library`) as plain links with `aria-current`, the exact
  shape of the Inbox's `ViewTabs` (the in-repo precedent for one
  destination with segmented views): URL-as-truth, shareable/
  reloadable/back-navigable, `min-h-touch-target` on every target
  (the 44px touch-audit floor holds — the triggers are `a[href]`,
  audited elements).
- `web/src/pages/DownloadsPage.tsx` + `web/src/pages/LibraryPage.tsx`
  — mount the segment under their PageHeaders (`view="queue"` /
  `view="library"`); page content, filters, rescan, dialogs untouched.
- `web/src/components/palette/CommandPalette.tsx` — the Navigate
  group is the SAME six destinations (adds Inbox + Attention, drops
  the standalone Library row); `NAV_ITEMS` exported for the pin. The
  palette's doc comment now states the I4 agreement.

**Specs & tests (AC2/AC3):**

- `web/test/primary-nav.test.tsx` (new, 6 tests) — THE destination
  pin: `NAV_TABS` ≤6 AND exactly the six-set in product order; the
  palette `NAV_ITEMS` === `NAV_TABS` (three surfaces agree); the only
  non-nav routes are the declared secondaries (manga/library — every
  destination stays reachable); the bottom bar renders exactly 6 links
  against the same hashes with NO `bottom-nav-library`; the segment
  links Queue↔Library with stable deep links + `aria-current`. The
  import of App.tsx itself fires the shell's module-level invariants.
- `web/e2e/a11y.spec.ts` — the tab-cycle spec rewritten for six tabs
  (`NAV_HREFS` 7→6, title/comment/steps updated) PLUS the e2e count
  pin: `header nav[aria-label="Primary"] a` must number exactly 6 —
  no silent eighth tab.
- `web/e2e/touch-audit.spec.ts` — the mobile-shell spec asserts
  exactly 6 bottom-bar destinations (count + the full membership
  loop: inbox/favorites/downloads/attention/settings + browse
  aria-current) and that `bottom-nav-library` is gone.
- `web/test/mobile-parity.test.tsx` — the BottomTabNav pattern suite
  mirrors the real six-destination set.

**Docs:** `docs/UX-WORKFLOWS.md` (the decision note — see AC1),
`docs/USER-GUIDE.md` (the "Find your way around" tab list, which was
stale at five tabs, now the six + the Queue/Library segment note),
`CHANGELOG.md` ([Unreleased]).

## Visual baselines (AC4)

All 32 committed fixtures regenerated via the documented
reviewed-update flow (`node_modules/.bin/playwright test -c
playwright.visual.config.ts --update-snapshots` against the running
vite) and re-verified green: **32/32 zero-tolerance** (`maxDiffPixels:
0`). Every fixture repaints — the desktop top tab row (7→6) and the
mobile bottom bar (7→6) appear in every page shot; the palette
fixtures gain the six-item Navigate group; downloads/library gain the
segment control.

## Gates (all via node_modules/.bin — D1 §8.1; npx never invoked)

- **tsc -b** — MY files compile clean (no errors in any touched
  file). The full-repo run during this story's window reported two
  errors in the CONCURRENT I1 lane's in-flight edits
  (`web/src/pages/SettingsPage.tsx` unused local, their new
  `web/test/site-vocabulary-gate.test.ts` AST typing) — both their
  files, both mid-sweep at read time, not this story's content (see
  Sequencing).
- **eslint** — clean on every touched file.
- **vitest (web battery)** — `node_modules/.bin/vitest run web/test
  --no-file-parallelism`: **53 files / 392 tests passed**, including
  the new primary-nav 6/6, mobile-parity 5/5, library-page,
  downloads-feed, attention-page, bootstrap-banner (App shell),
  user-visible-strings, docs-links.
- **e2e (default battery, both projects)** — full run: 106 passed;
  the 18 failures of that run ALL map to the three sibling lanes'
  in-flight uncommitted edits in the shared worktree (named below);
  on re-run after the tree settled: smoke/search/site-picker 21
  passed, mobile project 32 passed with 1 failure (mobile-parity:322
  settings — the I1 rename mid-landing) and 1 documented load flake
  (search-home:319, passed on retry). THIS story's surfaces are green
  in every run: a11y 3/3 (six-tab cycle + count pin), touch-audit
  mobile shell (6 destinations + count pin) + trigger audits,
  arrival-experience, smoke (Downloads/Settings/Manga), parity specs.
  The download-flow compose scenarios' `getByRole('link', { name:
  'Library' })` navigations resolve against the new segment link
  (same role, same name, same destination).
- **visual** — 32/32 (above).

## Sequencing (shared worktree)

This landed while three sibling lanes worked the same tree: the I1
copy sweep (SettingsPage + copy across web/src — their settings/
favorites spec failures + the tsc noise above), the R6 install-
progress unification (site-picker-smoke:335), and the archived
onboarding merge (server + web + playwright config + the settings
fixtures' first regen). Per the granite-crown same-worktree precedent
this story stages ONLY its own content: its whole files, its 32
fixtures, and its OWN hunks of the shared text files (UX-WORKFLOWS.md
was hunk-split — the I1 lane's resolution notes stay
working-tree-only for their commit). DISCLOSED entanglement: the PNG
fixtures are whole-file artifacts regenerated against the shared
tree, so the settings/favorites shots embed the I1 lane's uncommitted
'Sites' copy — the I1 lane regenerates on their landing (the last
regen wins; the gate stays green for whoever lands last, same tree).
