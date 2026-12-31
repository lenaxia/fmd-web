# fmd-web

A Dockerized, web-based rebuild of **FMD2 (Free Manga Downloader 2)** that
reuses FMD2's Lua site-module ecosystem and the FMD2-DB catalogs
**unchanged** — one ecosystem, one module set, no fork of site adapters.

**Auth (BREAKING, token-only):** the app's only credential is the R4
single app-wide API key — auto-generated on first run, manageable in
Settings → API, sent as `Authorization: Bearer`, optionally pinned via
`FMD_WEB_API_TOKEN`. The optional-password login was REMOVED: the app
performs no user authentication; every route serves unauthenticated
(*arr auth-None semantics). For user-facing auth put **Authelia,
Authentik or PocketID** in front via your reverse proxy — see
[docs/API.md](docs/API.md) (§ *Upgrading from password auth* for the
BREAKING migration note).

**A reverse proxy is REQUIRED (BREAKING, v0.5):** fmd-web accepts
connections only from loopback and from the proxies listed in
`FMD_TRUSTED_PROXIES`; any other peer gets a 403 naming that setting.
It also refuses foreign `Host` headers (DNS rebinding) and cross-origin
writes and WebSockets (CSRF), forbids framing, and never returns stored
secrets. `docker/compose.yml` ships Caddy in front (automatic TLS, app
port unpublished). Caddy, Traefik, nginx and SSO setups are in
[docs/REVERSE-PROXY.md](docs/REVERSE-PROXY.md).

Authoritative design: [`DESIGN.md`](DESIGN.md) (v5, review-converged —
revisions driven by `docs/REVIEW-001-design-review.md`,
`docs/REVIEW-002-design-review.md`, `docs/REVIEW-003-design-review.md`,
`docs/REVIEW-004-design-review.md`, and the release review
`docs/REVIEW-velvet-pulley-prosper.md`). This document covers the
repository layout, commands, and the Phase-0 toolchain contract.

## Quickstart

### Install from the published image (no local build)

Every `v*` tag push is a release (see *Release process* below): the
full gate battery re-runs in CI, the image is built from the tagged
commit, and lands on `ghcr.io/lenaxia/fmd-web` (public — no login
needed to pull). Run it:

```sh
docker pull ghcr.io/lenaxia/fmd-web:latest   # or pin an exact release: v0.7.0
docker network create fmd-web
# the app: NO published port — only the proxy container may reach it.
# --stop-timeout 30: the SIGTERM drain is bounded at 25 s; docker's
# default 10 s would SIGKILL a drain that needs longer.
docker run -d --name fmd-web --network fmd-web --init --stop-timeout 30 \
  -v fmd-web-data:/app/data --restart unless-stopped \
  -e FMD_HTTP_ALLOW_HOSTS='*' -e FMD_TRUSTED_PROXIES=fmd-web-proxy \
  -e FMD_PUBLIC_ORIGIN=http://localhost:8080 \
  ghcr.io/lenaxia/fmd-web:latest
# the required reverse proxy (Caddy), published on 127.0.0.1 ONLY — the
# loopback bind is what keeps other machines out → http://localhost:8080
docker run -d --name fmd-web-proxy --network fmd-web --restart unless-stopped \
  -p 127.0.0.1:8080:80 -v fmd-web-caddy:/data \
  caddy:2.11.9-alpine@sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0 \
  caddy reverse-proxy --from http://localhost --to fmd-web:3000
# first boot performs the D20 bootstrap (module+catalog sync);
# /readyz flips to 200 when done — the UI shows the progress banner.
```

**Exposing it to the LAN or the internet is a separate, explicit step:**
fmd-web has no login of its own, so anyone who reaches an exposed proxy
without single sign-on controls the instance (a Caddy site address only
matches the `Host` header — it does not restrict who connects). Use the
compose form below with `docker/compose.public.yml`, which refuses to
start without a real `FMD_SITE_ADDRESS` (DNS name → automatic TLS),
`FMD_PUBLIC_ORIGIN` and an SSO choice (`FMD_AUTH`) — see
[docs/REVERSE-PROXY.md](docs/REVERSE-PROXY.md). Already running a proxy?
Put the app on its network and set `FMD_TRUSTED_PROXIES` and
`FMD_PUBLIC_ORIGIN` — § *Behind an existing proxy*.

`FMD_HTTP_ALLOW_HOSTS` is the live-site switch: without it module HTTP
is loopback-only and every site call fails with `loopback transport
refuses non-loopback host: <host> — set FMD_HTTP_ALLOW_HOSTS …`. Images
built after 0.4.4 and `docker/compose.yml` default it to `*` (any
public host; private/link-local targets stay refused — IP literals and
hostnames that resolve to them, also for URLs handed to the FlareSolverr
sidecar; through a configured proxy only IP literals are checked, because
the proxy resolves the name — covers stay
bound to their module: its domain, or a cover url the module itself
returned); older tags need the `-e` above. Narrow
it to a csv of site hosts (`-e FMD_HTTP_ALLOW_HOSTS=mangapill.com,…`)
to pin egress — a site's off-domain image CDN then needs its own entry.

Or the compose form (mirrors `docker/compose.yml` — the Caddy `proxy`
in front on 127.0.0.1 only, the `app` port unpublished; the repo compose
accepts the same image via env overrides and adds the SSO-gated
`docker/compose.public.yml` exposure overlay):

```yaml
# docker-compose.yml (install form)
name: fmd-web
services:
  proxy:
    image: caddy:2.11.9-alpine@sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0
    command: caddy reverse-proxy --from http://localhost --to app:3000
    ports:
      - "127.0.0.1:8080:80"   # this machine only — LAN exposure needs SSO (docs/REVERSE-PROXY.md)
    volumes:
      - caddy-data:/data
    restart: unless-stopped
  app:
    image: ghcr.io/lenaxia/fmd-web:latest   # pin releases: v0.7.0
    init: true
    stop_grace_period: 30s   # the SIGTERM drain is bounded at 25 s (compose's default is 10 s)
    # no `ports:` — reachable only through `proxy`
    environment:
      PORT: "3000"
      NODE_ENV: production
      FMD_WEB_DATA_DIR: /app/data
      FMD_HTTP_ALLOW_HOSTS: "*"   # live site traffic (csv of hosts to narrow)
      FMD_TRUSTED_PROXIES: proxy  # required reverse proxy (docs/REVERSE-PROXY.md)
      FMD_PUBLIC_ORIGIN: http://localhost:8080   # REQUIRED with a trusted proxy: the URL people type
      # FMD_WEB_API_TOKEN: pin the script key in the environment
      # FMD_WEB_SECRET: set in production (seals accounts + settings secrets; unset = data/secret.key)
    volumes:
      - app-data:/app/data
    restart: unless-stopped
volumes:
  app-data:
  caddy-data:
```

…or point the repo's own compose at the published image (env
overrides — no file edits):

```sh
export FMD_WEB_IMAGE=ghcr.io/lenaxia/fmd-web FMD_WEB_IMAGE_TAG=v0.7.0
docker compose -f docker/compose.yml pull app proxy
docker compose -f docker/compose.yml up -d --no-build          # http://localhost:8080
# LAN/internet: DNS name + public origin + SSO are all required (Compose ≥ 2.24.4)
FMD_SITE_ADDRESS=fmd.example.com FMD_PUBLIC_ORIGIN=https://fmd.example.com FMD_AUTH=authelia \
  docker compose -f docker/compose.yml -f docker/compose.public.yml up -d --no-build
```

### Build from source

```sh
# 1. run the stack (builds the image; Caddy serves it on
#    http://localhost:8080, bound to 127.0.0.1 — LAN exposure: see above)
docker compose -f docker/compose.yml up --build
#    (compose.yml defaults FMD_HTTP_ALLOW_HOSTS='*' — live site traffic)
#    first boot performs the D20 bootstrap (module+catalog sync);
#    /readyz flips to 200 when done — the UI shows the progress banner.

# 2. open the app
xdg-open http://localhost:8080     # Browse → search → manga → download

# 3. tag a locally built image
FMD_WEB_IMAGE_TAG=v0.7.0 docker compose -f docker/compose.yml build app
```

No Docker? The process twin is the same app without the container. It
needs **Node ≥ 22.19** (`engines.node`; the image runs Node 24). npm only
warns about an older Node, and the server may then fail at runtime:

```sh
npm install
npm run build && npm run build -w @fmd/web
# (both builds are required: web/dist-web is the SPA build output and is
#  NOT in the repository — re-run the second command after every pull;
#  without it the boot log warns "no SPA bundle at …" and only the API works)
PORT=3000 FMD_STATIC_DIR=web/dist-web FMD_WEB_DATA_DIR=./data \
  FMD_HTTP_ALLOW_HOSTS='*' node server/dist/src/runtime-entry.js
# (the process twin has NO egress default — without the allow-list every
#  live site call is refused; the boot log says so: `egress: …`)
# open http://localhost:3000 on THIS machine — other machines are refused
# (403) until a reverse proxy fronts it. A proxy on the same host needs
# BOTH FMD_TRUSTED_PROXIES=127.0.0.1 AND FMD_PUBLIC_ORIGIN=<the URL people
# type> (the app refuses to start with the first but not the second —
# DNS-rebinding guard); exposing it beyond this machine also needs SSO
# (docs/REVERSE-PROXY.md)
```

The process twin's equivalent of the bundled proxy — Caddy on the same
machine, listening on loopback only (`bind`; a site address alone does
not restrict who connects) → http://localhost:8080:

```sh
cat > Caddyfile.local <<'EOF'
http://localhost:8080 {
	bind 127.0.0.1 ::1
	reverse_proxy 127.0.0.1:3000
}
EOF
caddy run --config Caddyfile.local --adapter caddyfile &
PORT=3000 FMD_STATIC_DIR=web/dist-web FMD_WEB_DATA_DIR=./data \
  FMD_HTTP_ALLOW_HOSTS='*' FMD_TRUSTED_PROXIES=127.0.0.1 \
  FMD_PUBLIC_ORIGIN=http://localhost:8080 node server/dist/src/runtime-entry.js
```

Docs: using the app → [`docs/USER-GUIDE.md`](docs/USER-GUIDE.md);
scripting (REST/WS, webhook) → [`docs/API.md`](docs/API.md);
operations → [`docs/runbook.md`](docs/runbook.md); the required proxy →
[`docs/REVERSE-PROXY.md`](docs/REVERSE-PROXY.md); product direction
("pipe with an inbox" — the decision record every story is chartered
by) → [`docs/DESIGN-NORTHSTAR.md`](docs/DESIGN-NORTHSTAR.md);
compatibility → `docs/COMPAT.md`; release details (decision status,
known-broken modules, hardening verification) → `docs/RELEASE-NOTES.md`.

### Screenshots

Taken from the e2e fixture app (fixture data only, no live site) on
amd64 CI: `web/e2e/docs-screenshots.spec.ts`, run by the `screenshots`
workflow (Actions → screenshots → Run workflow), whose
`readme-screenshots` artifact is committed to `docs/screenshots/`.

| Screen | Screenshot |
|---|---|
| Inbox — what arrived since you last looked | ![Inbox](docs/screenshots/inbox.png) |
| Browse — a site catalog | ![Browse](docs/screenshots/browse.png) |
| Manga — info and chapter list | ![Manga detail](docs/screenshots/manga.png) |
| Downloads — the queue with live progress | ![Downloads](docs/screenshots/downloads.png) |
| Settings → Sites — the module registry | ![Settings, Sites](docs/screenshots/settings-sites.png) |

## Repository layout (DESIGN.md §11)

```
fmd-web/
├── docker/            Dockerfile (multi-stage, non-root, healthcheck, ships the
│                      SPA) · compose.yml (Caddy `proxy` + app; opt-in `browser` profile)
│                      · compose.e2e.yml (test profile: mock upstream + app env)
├── server/            @fmd/server — API server + module engine + jobs + sync + db
│   ├── src/api/       Fastify routes, OpenAPI snapshot, WS hub + backfill, network guard, API key
│   ├── src/engine/
│   │   ├── lua/       worker pool (engine-per-worker), chunk cache, watchdog
│   │   ├── shims/     http · txquery · strings · crypto · duktape · pb · …
│   │   ├── state/     per-module shared state service (§5.3)
│   │   └── events/    binding tables GENERATED from contract/contract.json
│   ├── src/jobs/      queue lanes, download pipeline, packers, favorites, library
│   ├── src/runtime/   production assembly: D20 bootstrap, engine-backed live
│   │                  info, static SPA serving; runtime-entry.ts = the
│   │                  container entry (SIGTERM drain, readiness gate)
│   ├── src/sync/      FMD2 lua/ syncer (SHA pin) · FMD2-DB syncer
│   ├── src/db/        app.db migrations, catalog ro-attach, FTS sidecar
│   └── src/webhook/ · src/import/ · src/accounts/ · src/observability/
│                      the one webhook · FMD2 import · sealed module accounts · metrics/logs
├── contract/          @fmd/contract — machine-readable §5 contract
│   ├── contract.json  §5.2 event-binding table + surfaces, as data (source of
│   │                  generated code and CI drift checks)
│   ├── schema/        JSON Schema (draft 2020-12) for contract.json
│   ├── types.ts       EVERY cross-boundary interface/type lives here
│   ├── tools/         contract validator + toolchain-enforcement fixtures
│   └── test/          contract + toolchain tests (offline)
├── corpus/            @fmd/corpus — ground-truth triples (§13.1)
│   ├── harness/       FPC capture harness (D1) — Pascal skeleton + README
│   ├── fixtures/      recorded/synthetic triples (seed set)
│   └── runner/        offline replay loader/validator
├── web/               @fmd/web — React + Vite SPA: Inbox · Browse · Manga · Favorites ·
│                      Downloads · Library · Attention · Settings
│                      (typed API client GENERATED from the OpenAPI snapshot; see web/README.md)
├── e2e/               Phase-2 e2e assets: fixture lua tree + upstream fixtures,
│                      node:http mock-upstream.mjs, prep.mjs (builds the crafted
│                      catalog .7z + fixture zipball), shared e2e constants
├── DESIGN.md          the authoritative design (v5)
├── docs/              USER-GUIDE.md · API.md · runbook.md · REVERSE-PROXY.md ·
│                      DESIGN-NORTHSTAR.md · COMPAT.md · RELEASE-NOTES.md ·
│                      docker-pinning.md · REVIEW-*.md · per-story evidence-*.md ·
│                      screenshots/ (README images, captured by CI)
├── .github/workflows/ ci.yml (PR gates) · gates.yml · release.yml · site-liveness.yml ·
│                      screenshots.yml (README screenshots from the e2e fixture app)
├── scripts/ci.sh      the full gate battery CI runs (contract → lint → typecheck →
│                      engine boundary → test → design gates → web e2e + visual →
│                      corpus → e2e phase-2 → e2e phase-3; --live adds the smoke)
├── Makefile           thin wrapper over the npm scripts
├── vitest.config.ts   root vitest (all workspaces, coverage, offline)
├── eslint.config.js   flat config; boundary rules (see below)
└── tsconfig.base.json strict flag set shared by every workspace
```

Package manager: **npm workspaces** (root `package.json` workspaces =
`contract`, `server`, `corpus`, `web`). TypeScript builds run via
project references (`tsc -b`), so `contract` builds first automatically.

## Toolchain non-negotiables (apply to ALL stories)

| Gate | Enforcement |
|---|---|
| TypeScript strictest | `strict` + `noUncheckedIndexedAccess` + `exactOptionalPropertyTypes` + `noImplicitOverride` + `verbatimModuleSyntax` (tsconfig.base.json) |
| `any` banned | `@typescript-eslint/no-explicit-any: error` (eslint.config.js) |
| Explicit return types on exports | `@typescript-eslint/explicit-module-boundary-types: error` |
| Boundaries live in one place | every cross-boundary interface/type is an export of `contract/types.ts` |
| Tests run offline | no live network in unit/integration tests — local mock servers/loopback or recorded fixtures only (DESIGN.md §13.1) |

These are *proved*, not just configured:

- `contract/tools/fixture-tests/tsconfig-strict-fixture/` contains code
  violating each flag; `contract/test/toolchain.test.ts` runs `tsc` on it
  and asserts the exact error codes (TS1484/TS18048/TS7006/TS4114 +
  `exactOptionalPropertyTypes`), plus a clean control that must compile.
- `contract/tools/fixture-tests/lint-violations.ts` trips both boundary
  lint rules; the same test asserts eslint reports them (clean control
  included). The fixtures are excluded from the normal lint/typecheck
  pass and checked only by the enforcement test.

## Commands

```sh
npm install          # install all workspaces
npm test             # vitest run (all workspaces, offline)
npm run test:coverage# vitest + v8 coverage
npm run lint         # eslint . (flat config)
npm run typecheck    # tsc -b (project references; also emits dist/)
npm run build        # same as typecheck (tsc -b)
npm run ci           # scripts/ci.sh, the full battery PR CI runs: contract → lint →
                     # typecheck → engine boundary → test → design gates → web e2e
                     # + visual → corpus → e2e phase-2 → phase-3 (--live: + smoke)
make ci              # alias of the above
bash scripts/e2e.sh  # compose e2e gate (see "Compose e2e" below)
```

Add `--workspace @fmd/<pkg>` to scope any script to one package.

## Docker

```sh
docker compose -f docker/compose.yml up --build
# then: curl http://localhost:8080/healthz   (through the bundled Caddy proxy, 127.0.0.1 only)
```

- Multi-stage build (deps+build → runtime), non-root `USER node`,
  `HEALTHCHECK` against `/healthz`, ships the built SPA (`web/dist-web`)
  and runs `server/dist/src/runtime-entry.js`.
- The runtime assembles the REAL Phase-2 services and performs the
  **D20 first-run bootstrap**: with an empty data dir it syncs the lua
  tree at the configured pin, sweeps the registry, and installs the
  catalogs in `FMD_BOOTSTRAP_CATALOGS` — `/readyz` stays 503 (with the
  bootstrap stage as `reason`) until done. `/healthz` is liveness-only.
  A failed bootstrap (upstream unreachable) is retried indefinitely
  with capped exponential backoff (1.5 s doubling to 60 s) until it
  succeeds or SIGTERM; meanwhile `/readyz` reports the last failure and
  the retry countdown.
  Set `FMD_BOOTSTRAP_DISABLE=1` to skip the first-run sync entirely
  (see the env table below).
- SIGTERM → bounded drain (≤25 s bound): stops accepting, logs the
  queued-job flush, closes catalog stores, disposes engines, exits 0.
- Base image pinned by exact Node LTS minor AND index digest
  (`FROM …@sha256:…`, DESIGN.md §3 — the recorded pin + freshness check
  live in `docs/docker-pinning.md`; `scripts/compose-check.sh`
  re-resolves it against the registry on hosts with a docker CLI — the
  gates container has none, so PR CI checks it in its `docker` job on
  the VM).
- The `browser` profile (FlareSolverr + Chromium, §5.11) ships as an
  opt-in compose profile in `docker/compose.yml`: start it with
  `docker compose --profile browser up` and set
  `FMD_WEB_BROWSER_SIDECAR_URL=http://flaresolverr:8191`.
- Note: the enforcement tests structurally verify Dockerfile/compose
  (multi-stage, non-root, healthcheck, single active service); the real
  image is built on every PR by `ci.yml`'s `docker` job (build, run
  until its HEALTHCHECK says healthy, SIGTERM drain, then
  compose-check + the compose-mode e2e with Caddy in front), and again
  by the release workflow's `image` job, which pushes it.

## Release process

Before the tag, a release-prep PR bumps the versions and runs `npm run
changelog:assemble -- --version X.Y.Z --date YYYY-MM-DD`. This moves the
changelog fragments in `changes/unreleased/` into the dated CHANGELOG.md
section (`CONTRIBUTING.md`; the steps are in `docs/runbook.md`, "Release
prep").

A release is a **tag push** — pushing `v*` (e.g. `v0.7.0`) to the repo
triggers `.github/workflows/release.yml`:

0. **preflight** — seconds, plain `node`, no install:
   `scripts/release/version-check.ts <tag>` checks the tag against the
   root and workspace `package.json` versions and CHANGELOG.md, and
   prints the image tags the run will push. A bad tag fails here, not
   after the gate battery.
1. **gates** — the FULL battery re-runs in CI at the tagged commit via
   `scripts/ci.sh` (the single gate definition: contract, lint, tsc,
   engine-boundary + mutation, full vitest, design /
   no-chapter-number / no-channel-adapters gates, smoke + visual e2e
   with no exempted specs, corpus, e2e phases 2 + 3). Red gates = nothing publishes.
2. **image** — `docker/Dockerfile` (digest-pinned base) is built from
   the same commit and pushed to `ghcr.io/lenaxia/fmd-web` as
   `<tag>` + the `vX.Y` alias, plus `latest` only when the tag is the
   newest stable version (prerelease tags never roll `latest`); an
   SBOM (SPDX-JSON, `syft`) is attached to the run.
3. **release** — the GitHub Release is created from the tag with that
   version's CHANGELOG.md section as the body and `sbom.json` as its
   asset. Prerelease tags are marked as prereleases, and their body is
   the section of their core version (`v0.6.0-rc2` → `[0.6.0]`) unless
   the CHANGELOG has a section for the exact prerelease.

**Version = the root `package.json` `version`** — the single source of
truth. The server reads it at runtime (`server/src/version.ts`:
`/healthz`, Settings → About, the OpenAPI `info.version`), every
workspace `package.json` mirrors it, and the image job passes the tag
minus its `v` as the `FMD_WEB_VERSION` build arg: the Dockerfile stamps
it into `org.opencontainers.image.version` and **fails the build when
the tag's core version disagrees with `package.json`**. So a release
bumps the root + workspace `package.json` versions (and `npm run
api:snapshot`) in the release commit BEFORE tagging
(`scripts/test/release.test.ts` pins the invariants). Local builds
without the arg are labelled `local`.

**Release candidates** are tagged `vX.Y.Z-rcN` on a commit whose
`package.json` already says `X.Y.Z` — the core version is compared, so
`v0.6.0-rc2` builds on `0.6.0` and `v0.6.1-rc1` does not. The image
label reads the full tag (`0.6.0-rc2`); `/healthz` and Settings → About
read `package.json` (`0.6.0`). The final `vX.Y.Z` tag then goes on the
same (or a later) commit with no version bump. Each image also carries
`org.opencontainers.image.revision` (the tagged commit SHA) and
`org.opencontainers.image.source` (this repository).

`workflow_dispatch` re-runs the same pipeline for an existing tag
(releases are updated, images re-pushed, idempotent). No new secrets:
everything runs on the built-in `GITHUB_TOKEN`. The weekly
`site-liveness` workflow is unrelated and untouched.

## Environment variables (runtime)

| Variable | Default | Effect |
|---|---|---|
| `FMD_WEB_DATA_DIR` (alias `FMD_DATA_DIR`) | `./data` (container: `/app/data`) | Data-dir root: `app.db`, `library/`, `lua/` + `sync-state.json`, `bootstrap-state.json`, `catalogs/`, `fts/`, `covers/`, `downloads/`, `staging/`, `sync/`, `tmp/` (what each holds: runbook § *What is in the data dir*) |
| `PORT` | `3000` | HTTP listen port |
| `FMD_WEB_API_TOKEN` | unset (a token is generated on first run and stored in `app.db`) | Pins the R4 API key: a non-empty value overrides the stored one, Settings → API shows "Managed via environment" and regenerate answers 409 (runbook § *API token*) |
| `FMD_WEB_SECRET` | unset | Seals module accounts (site logins/cookies) in `app.db` with AES-256-GCM, and the settings secrets (proxy passwords, per-site cookie strings, webhook signing secret). Unset = account writes fail with `500 … FMD_WEB_SECRET is not configured`, and the settings secrets are sealed with a generated `<dataDir>/secret.key` instead (back it up with `app.db`); restoring a backup with a different secret means re-entering the accounts |
| `FMD_TRUSTED_PROXIES` | empty = loopback only (`docker/compose.yml`: `proxy`) | Required reverse proxy: IPs, CIDRs or hostnames allowed to connect and send `X-Forwarded-*`; every other peer gets 403 (docs/REVERSE-PROXY.md) |
| `FMD_PUBLIC_ORIGIN` | empty (`docker/compose.yml`: `http://localhost:8080`) | The browser-facing origin (e.g. `https://fmd.example.com`, csv for several): pins the Host and Origin checks (anti-DNS-rebinding / anti-CSRF). **Required whenever `FMD_TRUSTED_PROXIES` is set** — the app refuses to start without it |
| `FMD_ALLOW_DIRECT` | `0` | `1` admits any peer — testing only, loudly logged at boot |
| `FMD2_REPO` / `FMD2_LUA_SHA` / `FMD2_CODELOAD_URL` / `FMD2_TARBALL_API_BASE` | pinned defaults (D9); `https://codeload.githubusercontent.com` / `https://api.github.com` | Module-tree sync pin and its download hosts (codeload zipball, api tarball fallback); bumping the pin is a deployment act (runbook § *Pin bump*) |
| `FMD_SYNC_AUTO_BUMP` | unset | Refused: any enabling value (`1`/`true`/`yes`/`on`) fails config load (D9 — pin bumps are never automatic) |
| `FMD_LUA_DIR` | unset | Dev-only: stage+install this local lua tree, skipping the fetch |
| `FMD_DB_URL` / `FMD_DB_API_BASE` | pinned repo | FMD2-DB catalog upstream override (§6) |
| `FMD_CATALOG_7ZZ` | unset (`7zz` → `7za` on PATH → the bundled 7zip-bin) | Path of the 7z binary that extracts catalog downloads |
| `FMD_BOOTSTRAP_CATALOGS` | the three starter catalogs (MangaKatana, MangaKakalot, MangaNato) | D20 first-run bootstrap: csv of catalog ids to install on a **fresh** data dir (no modules or catalogs yet). A data dir past its first run (recorded in `bootstrap-state.json`; every 0.5.0 dir counts) never auto-installs from this list, even when it changes; install more in Settings → Sites |
| `FMD_BOOTSTRAP_DELAY_MS` | `0` | D20 minimum stage wall time (demo/e2e observability; leave 0 in production) |
| `FMD_BOOTSTRAP_DISABLE` | unset | D20 disable switch: `1` skips the first-run module+catalog sync ENTIRELY (bootstrap short-circuits to done, `/readyz` stays green, the lua-tree readiness check is dropped — the operator owns provisioning) |
| `FMD_NORMALIZE_PATHS` | unset | D5 opt-out: `1` (or the `--normalize-paths` CLI alias) switches filename resolution from the default Windows-desktop parity (tail truncation over `CurrentMaxFileNameLength`) to sanitized Linux-normalized paths — same sanitization, control units deleted, NO tail truncation |
| `FMD_HTTP_ALLOW_HOSTS` | empty (image + `docker/compose.yml`: `*`) | Non-loopback hosts module HTTP, page images and covers may reach over http/https (csv; `*` = any public host — required for live site traffic; TLS-verified, SNI set); loopback is always allowed; private/link-local targets stay refused even under `*` (IP literals and hostnames whose DNS answer is private — checked on the dialed address, and on every URL sent to the FlareSolverr sidecar before it is sent; a name like `127.0.0.1.nip.io` is not loopback; name a LAN host exactly to admit it; **with a global or per-site proxy set, a hostname is resolved by the proxy, not here**, so only IP literals are refused before the hop — use a proxy that cannot reach your private ranges); with an explicit csv, a site's off-domain image CDN needs its own entry. Unset/empty = loopback-only: every site call fails `loopback transport refuses non-loopback host: <host> — set FMD_HTTP_ALLOW_HOSTS …` (502 on `/api/info`) |
| `FMD_STATIC_DIR` | image: `/app/web/dist-web` | SPA dist dir served at `/` (explicit value always wins; unset = the image's bundle dir when that path exists, else API-only) |
| `FMD_WEB_BROWSER_SIDECAR_URL` | empty | §5.11 browser sidecar (FlareSolverr) — enables the `browser` profile wiring |
| `FMD_FAVORITE_THREADS` / `FMD_FAVORITE_INTERVAL_MS` / `FMD_FAVORITE_JITTER_MS` | 1 / 3600000 (1 h) / 30000 | §7.2 favorites scheduler: parallel checks, check interval, random delay added to each check. `FMD_FAVORITE_INTERVAL_MS` only seeds the interval: it is rounded to whole minutes (a value under 60000 is clamped to 1 min, with a startup warning), and once Settings → Favorites checks is saved (`favorites.scheduler` in `app.db`) the saved value wins and the variable is ignored |
| `FMD_CATALOG_LIVE_CONCURRENCY` | `2` | §6.8 live-scrape walks that run at once (browse of a site without a catalog); values above `4` are clamped to `4` |
| `FMD_CATALOG_LIVE_HOST_LIMIT` / `FMD_CATALOG_LIVE_TTL_MS` | `4` / 6 h | §6.8 per-host connection limit for scrape page fetches / live-scrape cache lifetime |
| `FMD_DOWNLOAD_STALL_TIMEOUT_MS` | 10 min | download lane watchdog: a chapter run that reports no progress this long is aborted and retried (failed `worker_stalled` once its attempts are spent) |

Full operational detail: `docs/runbook.md`.

## Compose e2e (Phase-2 exit gate) — one command

```sh
bash scripts/e2e.sh                # compose stack when docker is available …
bash scripts/e2e.sh --mode process # … or the process-mode twin (no docker)
```

Fully offline (fixtures + local mock upstream only). The scenario:

1. builds the repo + SPA and preps the fixture upstream tree
   (`e2e/prep.mjs`: crafted catalog `.7z` from a `masterlist` fixture db,
   codeload-shaped zipball of the fixture lua tree, commits JSON,
   recorded manga page);
2. boots the stack — `docker/compose.e2e.yml` (test profile) adds a
   digest-pinned `node:http` mock-upstream container (fixture catalogs +
   zipball mounted in) and retargets the app at it;
3. **Playwright bootstrap-watch** (before the readiness gate): the UI
   shows the D20 empty-state, the bootstrap progress banner appears
   (server stage surfaced via `/readyz` 503 `reason`), then clears;
4. `wait-on /readyz` gates the test startup on the bootstrap;
5. **Playwright main scenario**: browse latest (5 fixture entries) →
   FTS search `alpha` → manga detail with LIVE info through the seed
   module (`E2ESeed.lua` from the synced fixture tree, fetched against
   the mock upstream) → download request preview without sending →
   Download → Downloads shows the job `queued`;
6. evidence: mock request log (zipball + commits + `.7z` + site page —
   the only upstream traffic), non-root container `id`, SIGTERM drain
   ≤30s with flush-log assertions, image digest/SBOM record
   (compose mode), all dumped under `e2e/.tmp/artifacts/`.

Without a docker daemon (this sandbox), `--mode process` runs the same
runtime entry + mock script + Playwright specs as host processes —
same assertions, minus the container id/digest steps (documented in
`docs/docker-pinning.md`). In BOTH modes the compose leg is validated
with the real docker compose implementation first
(`scripts/compose-check.sh`: `docker compose config` merge render +
effective-config asserts + digest-pin freshness — daemon-less).

## Offline-test policy

Unit and integration tests NEVER touch the live network (DESIGN.md
§13.1): they use recorded fixtures (`corpus/fixtures`), in-process pure
functions, local spawns of repo tools (tsc/eslint), and loopback sockets
only (`127.0.0.1` — the healthcheck-stub test). The *live smoke suite*
is a separate, opt-in, nightly concern (§13.2) and must not ship in the
default `npm test`.

## Contract as data

`contract/contract.json` is the machine-readable §5 contract (the
15-dispatcher §5.2 event table, module surface, `TASK`/`MANGAINFO`
fields, require-shim table, capability flags, invariants), validated by
`contract/schema/contract.schema.json`. The
`server/src/engine/events` binding tables are GENERATED from it
(`bindings.generated.ts`), and the `contract:check` gate cross-checks
contract.json against a fresh parse of the Pascal dispatchers AND the
generated bindings (§13.5) — the §5.2 class of transcription error
cannot be reintroduced.

## License

fmd-web is licensed under the **GNU General Public License v2.0 only**
(`GPL-2.0-only`, see [`LICENSE`](LICENSE)): it is a derivative work that
re-hosts FMD2's GPLv2 Lua site modules. The `license` field of every
`package.json` and the image's `org.opencontainers.image.licenses`
label carry the same SPDX id.
