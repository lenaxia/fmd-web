# fmd-web — Per-Page UX Audit (read-only)

**Date:** 2026-11-18 · **Auditor:** UX pass over `web/src` at git `b83db04` + clean working tree (no `web/src` diffs), live preview on `127.0.0.1:3000` with real data (2 favorites, FanFox catalog installed).
**Favorites caveat:** a separate worker is fixing the Favorites page concurrently; everything below audits the **BEFORE state** (on-disk tree at audit time — `FavoritesPage.tsx` / `FavoritesColumns.tsx` as of commit `f01626c` lineage). Measurements were taken from the live DOM with Playwright (screenshots in `/tmp/opencode/ux-shots/`, kept out of the repo).
**Method:** full read of every page/route + dialogs/sheets/palette, plus DOM measurement of the Favorites grid at 1600/1280/900/390 px viewports and the Settings page height. No code was modified.

**Severity scale:** **P0** broken/confusing · **P1** friction · **P2** polish.

---

## 0. Route inventory (router.ts + App.tsx)

| Route | Page component | Notes |
|---|---|---|
| `#/browse` (default) | `SearchHomePage` | search-first home |
| `#/browse?sites=1` | `SitePickerPage` | site-first picker |
| `#/browse?site=` / `?catalog=` | `BrowsePage → SiteBrowse` | per-site catalog + auto-provision |
| `#/browse?allsites=1` | `AllSitesSearchPage` | union search |
| `#/manga?module=&url=` | `MangaPage` | detail + chapters + enqueue |
| `#/favorites` | `FavoritesPage` | **deep dive, §5** |
| `#/downloads` | `DownloadsPage` | job queue |
| `#/library` | `LibraryPage` | finished archives |
| `#/settings` | `SettingsPage` | 11 sections, one scroll |
| Global | `CommandPalette` (Cmd/Ctrl+K), `BottomTabNav` (<md), `Toaster`, `BootstrapBanner` | app shell |

---

## 1. App shell (header / nav / bottom tab bar / palette)

**(a) Purpose** — one persistent identity: brand, five primary tabs, search entry point, theme toggle; on mobile a fixed bottom tab bar with the same destinations and live Downloads badges.

**(b) Intended experience** — from anywhere: one tap to any tab, one click (or ⌘K) to search anything, always know download activity via the badge, never lose your place (URL-synced state everywhere).

**(c) Best practices** — sticky header ≤64px, ≥44px touch targets, `aria-current="page"` on the active tab, visible focus, badge counts with accessible names, safe-area inset for the bottom bar, keyboard shortcut discoverability (visible ⌘K hint, not keyboard-only).

**(d) Verdict — largely FOLLOWING.** This is the strongest layer of the app: both navs render identical destinations, `aria-current`, badge `aria-label`s, `BottomTabNav` targets are `min-h-touch-target` with safe-area padding and `scroll-padding-bottom` on `<html>`, `:focus-visible` global ring, `/` and ⌘K shortcuts have visible affordances, BootstrapBanner is `role="status"`.

Violations:

| # | Severity | Finding | Fix |
|---|---|---|---|
| S-1 | **P2** | `BootstrapBanner` copy leaks the internal spec id: “First-run bootstrap running (D20) — …” (App.tsx:138). Same family: Downloads “resynced after missed-event window (D19)” (DownloadsPage.tsx:71). Users don't know what D19/D20 are. | Strip ticket/spec ids from user-visible strings; keep them in comments/tests. |
| S-2 | **P2** | Nav badge text is `text-[10px]` / bottom-nav badge `text-[9px]` — below the ~12px legibility floor for secondary text (not a strict WCAG failure, but tiny). | Bump to 11–12px minimum; keep tabular-nums. |
| S-3 | **P2** | Header brand link on mobile is `min-w-touch-target` (44px) but visually just a 20px icon with no label — discoverability of “tap logo = home” is weak. | Acceptable; optionally add `aria-label="FMD Web home"`. |

---

## 2. Browse family

### 2.1 `#/browse` — Search home (`SearchHomePage.tsx`)

**(a) Purpose** — the front door: “I want to read X” starts at a search box over every installed catalog at once; recents + category chips when idle.

**(b) Intended experience** — land, type (or press `/`), see union results with per-site badges, narrow via facet chip into a site, or jump to “Browse sites”. Empty state teaches the model. URL stays shareable while typing.

**(c) Best practices** — search box ≥44px tall with ≥16px text (prevents iOS zoom), visible label, live-region loading, result count, progressive disclosure of facets, empty state with a recovery action, touch-safe chips.

**(d) Verdict — FOLLOWING.** `h-12` input with `text-base`, visible label + placeholder, `role="status"` for “Searching…”, StatPill counts, Load more, facet chips, recents rows with Clear, empty state with “Clear search” action and guide links with mobile touch bumps. The best page in the app.

| # | Severity | Finding | Fix |
|---|---|---|---|
| H-1 | **P2** | Loading is text-only (“Searching every installed catalog…”) — no skeleton rows; list pops in. | 3–5 skeleton rows (`ui/skeleton.tsx` already exists). |
| H-2 | **P2** | Idle state shows recents/chips *and* an EmptyState card (“What do you want to read?”) even when recents exist — double-height filler on first paint. | When recents exist, collapse the empty-state prose to one line. |
| H-3 | **P2** | “Clear” recents buttons are `h-6` (24px) — desktop-only nit; mobile is rescued by the Button base `max-md:min-h-touch-target`. | Optional `h-7`. |

### 2.2 `#/browse?sites=1` — Site picker (`SitePickerPage.tsx`)

**(a) Purpose** — site-first mode (FMD2 refugees): pick a site by name from the 454-module registry, grouped by language/category, with search + category chips + open-by-URL.

**(b) Intended experience** — type a site name or tap a category chip, tap the row, land in that site's list; see capability/state chips at a glance.

**(c) Best practices** — virtualized list at 454 rows, sticky group headers, URL-synced facets, empty states via the shared pattern, 44px rows.

**(d) Verdict — MOSTLY FOLLOWING.** Virtualization, URL-synced `?cats=`, grouped headers with counts, OpenByUrlInput, per-row badges. Two consistency gaps:

| # | Severity | Finding | Fix |
|---|---|---|---|
| SP-1 | **P2** | Empty results are bare `role="status"` `<p>`s (“No sites match …”) instead of the shared `EmptyState` card used everywhere else — visually inconsistent, no recovery action. | Use `EmptyState` with a “Clear filters” action. |
| SP-2 | **P2** | The search input + a separate “Search” submit button — the button does nothing beyond `preventDefault` (live filtering already runs per keystroke). A no-op primary button breaks the “buttons do what they say” contract. | Remove the submit button (input is `type="search"` with its own clear), or make Enter move focus to first result. |

### 2.3 `#/browse?site=<id>` — Site catalog view (`BrowsePage.tsx → SiteBrowse/CatalogEntries`)

**(a) Purpose** — one site's catalog: Latest / By title, live search, FMD2 filter panel (genres/status/etc. incl. `!`-exclusion), highlighted new/completed rows, metadata popover, per-row menu, deep link into manga.

**(b) Intended experience** — open a site (catalog installed → instant; missing → auto-prepare with progress + cancel; broken → clear dead-end), filter/narrow, click a row → manga page. Every filter state is in the URL.

**(c) Best practices** — URL as truth, replace-vs-push history discipline, applied-filter chips (recognize/refine/remove), progressive disclosure (Filters drawer), typed empty/error/loading states, virtualized list, count feedback.

**(d) Verdict — FOLLOWING (strongest data-page before Favorites' issues).** Provision states (installing/failed/cancelled/no-catalog) each have dedicated UI with retry/cancel; filters are disclosed behind one button and echoed as removable chips; `role="status"` everywhere; SourceBadge explains the serving channel quietly.

| # | Severity | Finding | Fix |
|---|---|---|---|
| B-1 | **P2** | Active-filter indicator is a literal “•” appended to the Filters label (“Filters •”) — invisible at a glance, not announced to AT, no count. | Badge with the active-filter count on the button + `aria-label="Filters, N active"`. |
| B-2 | **P2** | “Change site” button (h-7) sits inside the PageHeader *description* line — semantically odd placement (an action inside a description paragraph). | Move to PageHeader `actions` slot. |
| B-3 | **P2** | Loading state is a bare “Loading…” line while the catalog fetches — same skeleton gap as H-1. | Skeleton rows. |

### 2.4 `#/browse?allsites=1` — Union search (`AllSitesSearchPage.tsx`)

**(a) Purpose** — explicit “search from all sites” mode with per-site count facets, warning/excluded chips, per-row website badges.

**(b)/(c)/(d)** — same skeleton as the home union search; **MOSTLY FOLLOWING**, with one shared copy defect:

| # | Severity | Finding | Fix |
|---|---|---|---|
| AS-1 | **P2** | `UnionWarningChips`/excluded chips carry tooltips like “FMD2 parity: the all-sites search unions installed local lists…” (UnionSearchChips.tsx:99) — internal vocabulary (“FMD2 parity”) in a user tooltip. | Rewrite tooltips in user terms (“Sites without an installed catalog are skipped”). |
| AS-2 | **P2** | Empty idle state (`q === ''`) shows a second EmptyState card *below* the search bar repeating what the header already said. | Fold into one. |

---

## 3. `#/manga` — Manga detail (`MangaPage.tsx`)

**(a) Purpose** — the decision page for one title: metadata, chapter list with selection tools, favorite toggle, enqueue options (paused/save-to), dry-run preview.

**(b) Intended experience** — scan metadata, select chapters (all/invert/new), enqueue (optionically paused or to a custom dir), add to favorites; see which chapters are already downloaded.

**(c) Best practices** — clear page title (the manga title), metadata as a definition list, sticky-enough chapter toolbar, 44px row targets, selected-count feedback on the primary action, error/success live regions, back path that restores context.

**(d) Verdict — MOSTLY FOLLOWING.** Chapter toolbar (filter/sort/hide-downloaded/invert/select-new) is genuinely good, `aria-pressed` toggles, full-row label = touch target, enqueue success is a polite live region with job id, favorite errors surface inline.

| # | Severity | Finding | Fix |
|---|---|---|---|
| M-1 | **P1** | Back button navigates to `browse {}` (search home) when the page was opened from a *site list* via recents/palette/favorites — the user's list context is lost; only the `catalog=` param case restores. | Remember origin (e.g. `from=` query param written by entry rows) or default `history.back()` when history exists. |
| M-2 | **P1** | Missing data renders as bare em dashes in the metadata `dl` (6 fields: altTitles/authors/artists/genres/status/summary → “—”) — the same “stray em dash” pattern the owner flagged on Favorites. | Render “Unknown” / “—” in muted parentheses, or omit the row entirely when empty. |
| M-3 | **P2** | Double arrow on Back: `<ArrowLeft/>` icon **plus** literal “← Back to browse” text. | Drop the literal “←”. |
| M-4 | **P2** | Info card is `flex flex-row gap-6` at all widths — on a 390px phone the 128px cover + 24px gap leaves ~200px for the whole `dl`; labels wrap hard. | `max-md:flex-col` (cover on top). |
| M-5 | **P2** | The “Enqueue dry-run preview” `<pre>` block (raw JSON request bodies) is a developer artifact permanently at the bottom of the page. | Collapse behind a `<details>` “Show API preview”. |
| M-6 | **P2** | “Fetching live info…” is a bare line while the page's primary content loads — cover/metadata pop in late with no structure preview. | Skeleton card. |
| M-7 | **P2** | Chapter checkboxes are native `size-4` (16px) — fine (label wraps the row), but no visible `:focus-visible` difference on the checkbox itself beyond the browser default; the row button pattern elsewhere is nicer. | Acceptable; optionally style `accent-` + outline. |

---

## 4. `#/downloads` — Downloads (`DownloadsPage.tsx`)

**(a) Purpose** — the live queue: progress bars, state badges, pause/resume/retry/redownload, bulk ops, delete-with/without-file, search + state/date filters.

**(b) Intended experience** — watch jobs progress in real time (WS), act on failures, clear completed; trust the “Event stream” status line when live data hiccups.

**(c) Best practices** — live region for connection status, progress bars with accessible names + numeric text, destructive actions confirmed, legal-action gating, mobile row collapse, URL-synced filters.

**(d) Verdict — FOLLOWING.** The best-engineered page: `aria-label` per progress bar, done/total + rate text, state-token colors, mobile re-order (title+actions line 1, badge+progress line 2), delete confirm dialog distinguishing row-only vs row+file, every mutation error surfaces, WS status is transparent without being loud.

| # | Severity | Finding | Fix |
|---|---|---|---|
| D-1 | **P1** | “resynced after missed-event window (D19)” — internal ticket id inside an `aria-live` line users hear read aloud. | Drop “(D19)”. |
| D-2 | **P2** | Raw job-id chip (`code` = first 8 hex chars) on every desktop row — machine vocabulary in the scan line. | Move to the row menu / title tooltip. |
| D-3 | **P2** | Bulk “Delete completed” clears *all* completed rows with one confirm — no count in the dialog copy (“This will delete N completed jobs…”). | Include the count in the confirm. |
| D-4 | **P2** | Long errors truncate to `max-w-60` with only a `title` tooltip — keyboard/touch users can't read the full message. | Make the error an expandable line or wrap it. |

---

## 5. `#/favorites` — Favorites (**DEEP DIVE**, BEFORE state)

**(a) Purpose** — the tracking hub: every favorited title with its website, current chapter, save-to, check dates; run new-chapter checks (single or batch with scopes); act on results (download/queue/dismiss); manage each favorite (rename, transfer, enable, delete, import).

**(b) Intended experience** — open the tab, scan the list (title first!), hit “Check for new chapters”, decide in the sheet, done. Row actions are occasional, not primary — the *title and its state* are the content.

**(c) Best practices (columnar list)** — one shared grid context so headers and rows are the *same* grid; the variable (1fr) column goes to the content, fixed rails for metadata, a *bounded* action rail (overflow menu for the long tail); ~≥2:1 content:chrome ratio for the title column at all breakpoints; nulls rendered as words (“never”), never as bare punctuation; header inside the list's border; ≥44px touch targets (mobile); live regions for check progress; confirm destructive ops.

**(d) Verdict — NOT FOLLOWING at the layout layer.** The interaction design (scopes, sheet, dialogs, rename inline, per-row menu) is thorough and the a11y annotations are real (`aria-label`s on every icon button, measured 44px mobile targets via the Button base). But the **columnar layout is objectively broken**, and it's exactly the owner-reported cluster. Live-DOM measurements (Playwright, real data):

#### Measured evidence (container capped at `max-w-page` = 1024px)

| Viewport | Title col (rendered / needed) | Actions rail | Header “Ch.” at x | Row “Ch.” at x | Offset |
|---|---|---|---|---|---|
| 1600 (2xl) | **65px / 201px** — truncated to ~⅓ | **389px** | 792 | 398 | **394px** |
| 1280 (xl) | 201px / 201px (fits by luck of the sample) | 148px | 632 | 479 | **153px** |
| 900 (md) | 201px | 148px | 720 | 567 | **153px** |
| 390 (mobile) | stacked, fine | 324px | (header hidden) | — | — |

Also measured: every row renders a `—` status badge (both live rows) and the meta line reads “… added 2026-11-18 17:34 · checked — · updated —”.

#### Violations

| # | Severity | Finding | Root cause | Fix |
|---|---|---|---|---|
| F-1 | **P0** | **Headers misaligned with columns at every grid breakpoint** (153–394px off; measured above). | Three compounding causes: (1) `FavoriteColumnHeader` is a *separate grid container* whose last `max-content` track is an **empty `<span/>`** → collapses to 0px, while each row's same track holds the action buttons → 0 vs 148/389px; the 1fr title track absorbs the difference differently in each container. (2) The header sits *outside* `ListPanel`, so the row's extra `li` padding (`px-1`) adds a 5px base shift. (3) Above 100 favorites ListPanel virtualizes and the `li` padding becomes `px-3` → a *different* (+8px) shift appears. | Make header + rows ONE grid: either a single CSS grid per list with `subgrid` support, or (simplest) give the actions track a **fixed width** (`w-44` etc.) so `max-content` can't diverge, move the header INSIDE the bordered panel (ListPanel `header` slot exists and renders inside), and normalize padding (li carries `px-3`, row drops its own `px-3`). |
| F-2 | **P0** | **Title column squished / action buttons hog width** at 2xl: title 65px vs actions 389px (38% of the 1024px container) — “Sousou no Frieren Anthology” renders as “Sousou no Frie…”. | Fixed data tracks (432px) + 6 gaps (72px) + unbounded `max-content` action rail (389px with the 2xl text labels “auto-download / Check now / Remove”) leave minmax(0,1fr) ≈ 65px. The 2xl label restore (`2xl:inline`) makes the *widest* screens the *tightest* — inverted responsive behavior. | Keep actions icon-only at every width (aria-labels already exist) and move Check now/Remove into the overflow menu below xl; or fix the rail at a constant ~120px. Reclaim the 2xl budget for the title. |
| F-3 | **P1** | **Stray em dashes**: status badge renders a literal `—` for `status: null` (FavoritesPage.tsx:153 — measured on both live rows); dates render `—` (FavoritesColumns `formatFavoriteDate`), Ch. column `—`, meta line “checked — · updated —”. | Null placeholders chosen for tabular brevity read as broken glyphs, especially inside a *badge*. | Badge: omit when null (or “unchecked”); dates: “never”; chapter: “—” acceptable *inside a right-aligned column* but use “never checked” in the meta sentence. |
| F-4 | **P1** | The row's md+ index number (`w-6`) indents the title text 24px past the header's “Title” label — even a fixed F-1 leaves this micro-misalignment. | Index lives inside the title cell, header has no matching gutter. | Drop the index (FMD2 doesn't number favorites) or add the gutter to the header. |
| F-5 | **P1** | Single-row “Check now” failures are **silent**: `checkNow.mutate` has no `onError` → the button just re-enables (batch has an ErrorBanner; single doesn't). | Missing error path. | `onError` → toast/error banner. |
| F-6 | **P2** | “Check for new chapters” toolbar button *looks* like an action but only opens the scope menu (All/Enabled/Disabled) — a disguised split-button. | DropdownMenuTrigger on the primary button. | True split-button (action + chevron) or default-scope action with a separate scope caret. |
| F-7 | **P2** | At xl+ the `FavoriteColumnMeta` secondary line duplicates data already shown in columns (Website appears in column *and* meta) — by design it carries “added”, but it renders everything. | Meta is unconditional. | At xl+, reduce meta to “added …” only (the column set intentionally excludes it). |
| F-8 | **P2** | Rename mode: `md:col-span-6` spans 6 of 7 xl tracks → the five data cells wrap to row 2 while actions stay on row 1 — a transient but jarring reflow; Enter doesn't save, Esc doesn't cancel (mouse-only Save/Cancel). | Span math + no key handlers. | `col-span-full`; `onKeyDown` Enter=save, Esc=cancel. |
| F-9 | **P2** | Header is `aria-hidden` with no programmatic column labels — sighted-screen-reader users get title+meta only (defensible for a list, but the *visual* header then has zero a11y cost to fix alongside F-1). | — | With F-1's single grid, a real `<table>`/`role="table"` or per-cell `title`s (already present) suffice. |

**Same patterns elsewhere (checked):** the header/grid misalignment is Favorites-only (Browse/Downloads/Library rows are single-container flex rows — nothing to desync). The **em-dash nulls** recur on Manga detail (M-2). The **unbounded action rail vs truncating title** exists in mild form on Downloads rows (title flexes against a fixed `w-40` progress + buttons — acceptable) and Library (single button — fine).

### 5.x Favorites overlays

| Overlay | Verdict | Issues |
|---|---|---|
| `NewChaptersSheet` (bottom sheet) | **Strong** — drag-dismiss grabber, per-row + global decisions, pending counter, pre-queued badges, focus/Esc via Radix. | **P1:** `SheetDescription` opens with **“frmNewChapter parity: download the new chapters…”** — internal FMD2 form name in user-facing copy (NewChaptersSheet.tsx:257). P2: decision buttons `h-7` (mobile rescued by Button base). |
| `TransferDialog` | Good preview-then-commit flow. | **P1:** description starts **“frmTransferFavorites parity: pick the target site…”** (TransferDialog.tsx:106) — same jargon leak. P2: “dry-run live” is engineer-speak. |
| `SaveToDialog` | Fine — labeled input, inline error, destructive-neutral. | P2: no validation/hint for path shape beyond placeholder. |
| `DeleteFavoriteDialog` | Good — names the favorite, explains ledger retention, destructive styling. | — |
| `ImportFavoritesDialog` | (read) multi-step with module choice; consistent dialogs. | P2: long instruction copy; fine. |

---

## 6. `#/library` — Library (`LibraryPage.tsx`)

**(a) Purpose** — finished artifacts: what downloaded, how big, when; retrieve the file.

**(b) Intended experience** — scan newest-first, download an archive, see counts.

**(c) Best practices** — scannable rows, human dates/sizes, single clear action per row, empty state pointing at the enqueue path.

**(d) Verdict — MOSTLY FOLLOWING.** EntryRow rhythm, StatPill count, guide-linked empty state.

| # | Severity | Finding | Fix |
|---|---|---|---|
| L-1 | **P1** | Timestamps render as raw `toISOString()` — “2026-11-18T17:34:02.117Z” in the meta line (LibraryPage.tsx:36). Machine format, timezone-hostile. | Locale date-time (or the Favorites UTC formatter for determinism). |
| L-2 | **P2** | No delete/cleanup action from the library row (delete-with-file lives only on the Downloads job) — a finished-then-deleted job's file is unreachable here. | Row menu → “Delete file” (with confirm). |
| L-3 | **P2** | Filename shown as a `code` chip — scan noise before size/date; fine but could be the title's second line only on hover/expand. | — |

---

## 7. `#/settings` — Settings (`SettingsPage.tsx` + 10 section components)

**(a) Purpose** — configuration hub: module registry (the real content: 454 sites with facets/bulk controls), global proxy, API token, performance/retention/filename policy, diagnostics, about, output defaults, favorites engine settings, accounts (per-site cookies).

**(b) Intended experience** — find a site, toggle/configure it; occasionally set global knobs; first-run bootstrap guides you in.

**(c) Best practices** — sectioned layout with in-page navigation (anchor nav or tabs) for >2 screens of content; URL-addressable sections; confirm destructive bulk ops; visible saved-state feedback; progressive disclosure per module row.

**(d) Verdict — MIXED.** The module-list engineering is good (URL-synced facets `?q=&lang=&h=&setup=`, true category counts after client sort, filtered-scope bulk controls with destructive confirm, virtualization, per-row editor with options/cookies/proxy, progress toasts). But the page is **one 4,686px-tall undifferentiated scroll** (measured at 1440px) mixing global config, secrets, and the registry with no wayfinding.

| # | Severity | Finding | Fix |
|---|---|---|---|
| T-1 | **P1** | No section navigation and no URL anchoring: 11 stacked sections, 4,686px tall — finding “Accounts” is a scroll hunt; screen-reader heading-jump is the only nav. | Sticky section nav / tabs (`?section=`), or split Websites (registry) from Settings proper. |
| T-2 | **P2** | Section order buries the registry (the page's main job) below ten rarely-touched forms. | Registry first (or its own tab), globals grouped. |
| T-3 | **P2** | Cookies editor starts empty — existing cookies are never shown; “Save cookies” with a fresh string silently *replaces* what's there. | Load current value into the textarea (or show a masked placeholder + explicit overwrite copy). |
| T-4 | **P2** | ProxySettings tooltip leaks “(§5.11)” spec references (ProxySettings.tsx:72,80). | User-language tooltips. |
| T-5 | **P2** | Module editor “Saved. Module `<id>` updated (disabled).” — raw hex id in the success line; id also rides `module-meta` next to the name. | Use the module *name*. |
| T-6 | **P2** | Sync-success blocks print long technical summaries (tree SHA prefix, per-catalog `id:state` CSV) inline at the top of the page. | Collapse into a details/toast; keep failures visible. |
| T-7 | **P2** | `text-sm` inputs (<16px) trigger iOS focus-zoom on mobile settings forms. | `max-md:text-base` (the Input base already handles height, not font size). |

---

## 8. Global overlays

| Overlay | Verdict | Issues |
|---|---|---|
| `CommandPalette` | **Strong** — cmdk semantics, groups (Navigate/Recent/Sites/Actions), disabled+explained unavailable sites, toasts for async actions. | P2: “Check favorites for new chapters” action ends in a toast — the decision sheet never opens (user must then navigate to Favorites to act on results). Wire the palette check to surface the sheet globally or navigate on completion. |
| `Toaster` (sonner) | Fine — bottom-right, out of the bottom-nav's way on mobile. | — |
| Dialogs (favorites/downloads) | Radix focus trap + Esc; consistent Cancel-left/destructive-right. | — |

---

## 9. Cross-cutting strengths (keep)

- **Token discipline** — one token file, both themes, no color literals (enforced by gate script); global `:focus-visible` ring.
- **Touch discipline at the component layer** — Button/Input/Select/dropdown items all carry `max-md:min-h-touch-target`; measured 44px on mobile even where pages force `h-7`.
- **State coverage** — every fetch has pending (`role=status`), typed error (`role=alert`), and designed empty states; destructive ops confirm.
- **URL-as-truth** — filter state syncs to the hash with replace-vs-push history discipline on every list page.
- **Live regions** — search, checks, syncs, enqueue, WS status all announce politely.

---

## 10. Fix list (mapped to pages)

### P0 — broken/confusing (do now)
1. **Favorites: header↔column misalignment at all grid breakpoints** (F-1) — single shared grid / fixed action track / header inside the panel / uniform row padding. *(Favorites page — owner report #3)*
2. **Favorites: title column collapsed to ~65px at 2xl while actions take 389px** (F-2) — bound the action rail (icon-only + overflow menu below xl); give the title the reclaimed space. *(Favorites page — owner report #1+#2)*

### P1 — friction
3. Favorites: em-dash status badge + `checked — / updated —` nulls → words or omission (F-3). *(owner report #4; same pattern on Manga detail M-2)*
4. Favorites: md+ index indent vs header label (F-4) — fold into the F-1 grid fix.
5. Favorites: silent single-row Check-now failure (F-5).
6. Favorites sheet/dialog copy: “frmNewChapter parity:” / “frmTransferFavorites parity:” jargon (NewChaptersSheet, TransferDialog).
7. Manga: back button loses site-list context (M-1); em-dash metadata nulls (M-2).
8. Downloads: “(D19)” in the aria-live status line (D-1).
9. Library: raw ISO timestamps (L-1).
10. Settings: no section nav over a 4,686px single scroll (T-1).

### P2 — polish (grouped)
- **Copy/jargon sweep:** D20 (BootstrapBanner), §5.11 (ProxySettings), “FMD2 parity” tooltips (UnionSearchChips), dry-run JSON block on Manga (M-5), raw hex ids (Downloads D-2, Settings T-5), sync-summary walls (T-6).
- **Loading skeletons:** Search home H-1, Site browse B-3, Manga M-6.
- **Consistency:** SitePicker empty states → shared EmptyState (SP-1); no-op Search button (SP-2); “Filters •” indicator → count badge (B-1); action-in-description placement (B-2); duplicate idle EmptyStates (H-2/AS-2).
- **Favorites polish:** split-button scopes (F-6), xl meta duplication (F-7), rename reflow + Enter/Esc (F-8).
- **Mobile:** Manga info card stacks below md (M-4); settings input font ≥16px (T-7).
- **Downloads/Library:** bulk-delete count in confirm (D-3), error expandability (D-4), library row file-management (L-2/L-3).
- **A11y nits:** tiny badge text (S-2), brand aria-label (S-3), palette check→sheet wiring (CommandPalette).

---

*Read-only audit; no application code was modified. Favorites findings describe the BEFORE state at audit time — reconcile with the concurrent Favorites rework before filing duplicates.*
