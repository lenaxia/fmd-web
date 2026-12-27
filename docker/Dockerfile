# fmd-web image (DESIGN.md §11 docker/).
#
# Multi-stage: build (full workspace + tsc -b) → runtime (prod deps +
# dist trees, non-root `node` user, healthcheck stub).
#
# Base image is pinned to an exact Node LTS minor BY INDEX DIGEST
# (DESIGN.md §3 reproducibility, docs/docker-pinning.md): the same
# sha256:1c18d9ab… multi-arch index digest docker/compose.e2e.yml pins
# for the e2e mock container, so scripts/compose-check.sh (the e2e leg
# of scripts/ci.sh) re-resolves it against the registry at gate time
# and a drifted base fails the battery BEFORE any release publishes
# (the release workflow builds this file verbatim). Exact-minor bump
# procedure: resolve the new digest (docs/docker-pinning.md), update
# BOTH FROM lines here, the e2e mock pin, and the recorded table.
FROM node:24-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f AS build

WORKDIR /app

# Workspace manifests first for layer-cached installs.
COPY package.json package-lock.json ./
COPY contract/package.json contract/
COPY server/package.json server/
COPY corpus/package.json corpus/
COPY web/package.json web/
RUN npm ci --no-audit --no-fund

# Sources + build (project references build contract → server/corpus/web;
# the SPA bundle is built by vite into web/dist-web for the runtime layer).
COPY tsconfig.base.json tsconfig.json ./
COPY contract ./contract
COPY server ./server
COPY corpus ./corpus
COPY web ./web
RUN npm run build \
    && npm run build -w @fmd/web \
    && npm prune --omit=dev --no-audit --no-fund

FROM node:24-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f AS runtime

# Release stamp (0.1.0): OCI image label + the composed fmd-web:<tag>
# name (compose.yml FMD_WEB_IMAGE_TAG, default `local`). Keep in sync
# with package.json + CHANGELOG.md — the release gate asserts it.
LABEL org.opencontainers.image.title="fmd-web" \
      org.opencontainers.image.version="0.1.0" \
      org.opencontainers.image.description="Dockerized web rebuild of FMD2 running FMD2's Lua site-module ecosystem and FMD2-DB catalogs unchanged (DESIGN.md v5)" \
      org.opencontainers.image.licenses="MIT"

# FMD_HTTP_ALLOW_HOSTS=* — the image ships the documented LIVE setting
# (operator review F1: unset, every site call 502'd with "loopback
# transport refuses non-loopback host" and the image could download
# nothing). `*` admits public hostnames for module HTTP only: the code
# default stays loopback-only (hermetic), private/link-local IP literals
# stay refused even under `*` (EgressPolicy SSRF guard), covers stay
# bound to the addressed module's domain, and every hop is still the
# module's own (module-validated outbound, NORTHSTAR §3). Narrow it to a
# csv of site hosts with `-e FMD_HTTP_ALLOW_HOSTS=a.com,b.net`.
ENV NODE_ENV=production \
    PORT=3000 \
    FMD_WEB_DATA_DIR=/app/data \
    FMD_HTTP_ALLOW_HOSTS=*

WORKDIR /app

# The base image needs no OS packages for sodium-native (it ships its own
# prebuilt libsodium binaries for linux-x64); the catalog 7z extractor
# (DESIGN.md §6.3) ships through node_modules (7zip-bin's per-platform
# 7za, §11 sync/db resolution order FMD_CATALOG_7ZZ → 7zz → 7za →
# 7zip-bin), so no apt layer is needed. A native-module smoke check runs
# at image build time below (crypto shim backends, DESIGN.md §5.7).
RUN mkdir -p /app/data \
    && chown node:node /app/data

COPY --from=build --chown=root:root /app/package.json ./package.json
COPY --from=build --chown=root:root /app/node_modules ./node_modules
COPY --from=build --chown=root:root /app/contract/package.json ./contract/package.json
COPY --from=build --chown=root:root /app/contract/dist ./contract/dist
COPY --from=build --chown=root:root /app/server/package.json ./server/package.json
COPY --from=build --chown=root:root /app/server/dist ./server/dist
COPY --from=build --chown=root:root /app/corpus/package.json ./corpus/package.json
COPY --from=build --chown=root:root /app/web/package.json ./web/package.json
# SPA bundle (vite build outDir: dist-web — web/dist is the tsc output).
COPY --from=build --chown=root:root /app/web/dist-web ./web/dist-web

# 7zip-bin@5.2.0's registry tarball ships linux/x64/7za WITHOUT the
# exec bit (mode 644 — verified against the published tarball); the
# extractor smoke check below and the runtime catalog extraction (§6.3)
# both need it executable. The dev sandbox's tree carries a locally
# chmod'd copy, which is why this only surfaced in the first real
# image build (release workflow run 47004540573, EACCES X_OK).
# Arch-aware: the build platform's own binary (linux/<process.arch>) —
# the runtime resolver (server/src/sync/db/extract.ts) picks the same.
RUN chmod +x "node_modules/7zip-bin/linux/$(node -p process.arch)/7za"

# Native backend smoke check (sodium-native for the crypto shim,
# DESIGN.md §5.7): fails the image build when the prebuilt libsodium
# binary does not load in the runtime layer.
RUN node -e "const s = require('sodium-native'); if (typeof s.crypto_scalarmult !== 'function') process.exit(1); console.log('sodium-native OK in docker target');"

# Catalog extractor smoke check (DESIGN.md §6.3): the docker-shipped 7z
# binary must resolve and run in the runtime layer.
RUN node -e "const fs = require('fs'); const p = require.resolve('7zip-bin/linux/' + process.arch + '/7za'); fs.accessSync(p, fs.constants.X_OK); require('child_process').execFileSync(p, ['--help'], { stdio: 'ignore' }); console.log('7z extractor OK in docker target:', p);"

# Non-root (official image ships the `node` user, uid 1000).
USER node

EXPOSE 3000
VOLUME /app/data

# Healthcheck stub against the placeholder /healthz endpoint.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||'3000')+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

# SIGTERM → bounded drain (server/src/runtime-entry.ts, DESIGN §4).
# dist/src/ layout: the composite project emits src + test trees. The
# runtime serves the SPA from /app/web/dist-web by DEFAULT (unset
# FMD_STATIC_DIR; the path exists in this image) — an explicit
# FMD_STATIC_DIR still overrides — and gates /readyz on the D20
# first-run bootstrap.
CMD ["node", "server/dist/src/runtime-entry.js"]
