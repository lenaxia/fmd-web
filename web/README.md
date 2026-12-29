# @fmd/web — React SPA (DESIGN.md §10/§11)

React + Vite + TypeScript (strictest) SPA over the §10 API: **Inbox**
(home), **Browse** (search, site picker, all-sites search), **Manga
detail**, **Favorites**, **Downloads**, **Library**, **Attention**
(failure triage) and **Settings**. The user-facing tour is
[docs/USER-GUIDE.md](../docs/USER-GUIDE.md); the first version was
Phase-2 story `tsk-crimson-leopard-sweeps`.

## Stack choices (documented, per the task contract)

| Concern | Choice | Why |
|---|---|---|
| Build | **Vite** (no React plugin) | esbuild applies the automatic JSX runtime from `tsconfig` (`jsx: react-jsx`); one less dep, same output. |
| Typed API client | **openapi-typescript** → `src/api/openapi.d.ts` + **openapi-fetch** runtime | The client is GENERATED from the committed snapshot (`server/src/api/openapi.snapshot.json`) — never hand-written against routes. Call sites are keyed by path literals from the generated `paths` type, so a route rename/removal breaks `tsc`. Regenerate: `npm run gen:api -w @fmd/web`. |
| Server state | **@tanstack/react-query** (v5) | All server state (queries/mutations/cache) lives in React Query; local UI state stays in `useState`/`useRef`. No other store exists. WS events patch query caches; a D19 `resync` hint invalidates. |
| Routing | hand-rolled hash router (`src/router.ts`) | Eight routes (`#/inbox`, `#/browse`, `#/manga`, `#/attention`, `#/downloads`, `#/favorites`, `#/library`, `#/settings`) + query params is the entire surface — a router dependency buys nothing. |
| WS (D19) | `src/state/ws-backfill.ts` — transport-agnostic state machine | `idle → connecting → open|backfilling → reconnecting` with capped exponential backoff; hello carries the last event id (backfill cursor); `resync` clears the cursor and triggers a full refetch (ring buffer: 1000 events/job, 15 min — §10/D19). |
| Component tests | vitest (jsdom env per file) + Testing Library + user-event + jest-dom | Request-recording mock fetch (`test/helpers.tsx`) — fully offline (§13). |
| E2E | **Playwright** against the real Vite dev server with a fixture-driven mock API | `page.route` fulfills every `/api/…` call from `e2e/fixtures.ts`; `page.routeWebSocket` mocks the `/ws` event stream. Offline. Two projects (`desktop`, `mobile` 390×844 touch) in `playwright.config.ts`; the zero-threshold visual fixtures in `playwright.visual.config.ts` (`e2e/visual/fixtures/linux/`, certified on amd64 CI only); the README screenshots in `playwright.screenshots.config.ts` (captured by `.github/workflows/screenshots.yml`). |

Strictness flags all come from `../tsconfig.base.json` untouched
(`strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`,
`verbatimModuleSyntax`, …); only module/JSX settings are overridden for
the browser toolchain (documented in `web/tsconfig.json`).

## API drift gate

`web/test/api-drift.test.ts` regenerates the client from the committed
snapshot in-memory and byte-compares against `src/api/openapi.d.ts`:
a route change in the snapshot without `npm run gen:api -w @fmd/web`
FAILS the build. A negative control proves the harness reacts to route
additions.

## §5.1 combobox INDEX semantics

A combobox option's STORED value is the item INDEX inside `items`, never
the label. The editor renders labels and submits integers
(`collectOptionValues` — unit-tested in `test/options-editor.test.tsx`,
including out-of-range refusal).

## Commands

```sh
npm run dev -w @fmd/web        # Vite dev server :5173 (same-origin API)
npm run gen:api -w @fmd/web    # regenerate src/api/openapi.d.ts from the snapshot
npm run build -w @fmd/web      # vite build → web/dist-web (build output, gitignored)
npm test                       # root vitest (includes web/test, offline)
npm run e2e -w @fmd/web        # Playwright desktop + mobile projects (starts the dev server itself)
npm run e2e:visual -w @fmd/web # visual regression vs the committed amd64 fixtures
npm run e2e:screenshots -w @fmd/web  # README screenshots → docs/screenshots/ (commit only CI's amd64 output)
node_modules/.bin/playwright install chromium  # once, before e2e
```

## Notes / known limits

- The §10 read model (`ModuleSummary`) carries the option descriptors
  with `defaultValue` plus the STORED `optionValues` (only the names the
  operator set); the editor seeds drafts from the stored value and falls
  back to `defaultValue` (`OptionsEditor`).
- Catalog ids equal the site module id (§6.4); Browse takes `?catalog=`
  and the D20 empty state guides catalog selection when absent.
- `ws-protocol.ts` holds the client-side §10 wire shapes; the server's
  WS hub (`server/src/api/ws/hub.ts`) speaks the same frames.
