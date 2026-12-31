# fmd-web API scripting cookbook (R4)

The REST/WS API is a first-class surface (docs/UX-PARITY.md R4): everything
the UI can do is API-reachable, and it stays that way. This cookbook is the
scripting manual — every example was EXECUTED against the real runtime and
the captured output lives in [docs/evidence-api-scripting.md](evidence-api-scripting.md).

Reference material:

- **OpenAPI document** — served by the running app at `GET /api/openapi.json`
  (`info.version` = the server version) and committed as
  `server/src/api/openapi.snapshot.json` (generated from the zod schemas; `GET /api/…`
  operations, request/response types, `securitySchemes`). Regenerate with
  `npm run api:snapshot`. CI checks real responses and real ids against it
  (`server/test/api/openapi-contract.test.ts`), so the spec cannot drift from the server.
  The document also carries the live surfaces: a `webhooks` section with one POST per
  webhook event class (the delivery body schema of each), and `x-websocket` pointing at
  the `/ws` frame schemas (`WsClientMessage`, `WsServerMessage`). Binary responses are
  declared as what they are: `application/octet-stream` for a library file, `image/*`
  for a cover.
- **Path ids** — each `{id}` is declared with the shape the server parses:
  module/catalog ids are 32 lowercase hex, job and library ids are decimal integer
  strings (`"12"`), and a favorite id is `LowerCase(ModuleID + Link)` — percent-encode
  the WHOLE favorite id as one path segment.
- **Typed client** — the SPA's client (`web/src/api/openapi.d.ts`) is generated from
  the same snapshot (`npm run gen:api -w @fmd/web`); scripts in TypeScript can do the
  same with `openapi-typescript`.
- **Runbook** — token lifecycle, env pinning and the token-only contract:
  [docs/runbook.md](runbook.md) § *API token (R4)*.

## Authentication — API key only

ONE token per deployment, Sonarr/Radarr-style: 32-byte hex, auto-generated on
the first start of EVERY unpinned deployment (an *arr-style script key),
manageable in **Settings → API** (masked key, reveal, copy, Regenerate),
optionally pinned via the `FMD_WEB_API_TOKEN` environment variable for
headless deployments. There are never multiple tokens, token lists, per-user
or per-scope tokens — if a future need sounds like "another token", the
answer is a regenerate of the single key.

The token is the app's ONLY credential (the optional-password mode was
REMOVED — owner decision 2026-11): the app performs no user authentication.
For user-facing auth, put **Authelia, Authentik or PocketID** in front via
your reverse proxy — that is the documented and supported pattern.

**The reverse proxy is REQUIRED** (owner ruling 2026-12-27): the app admits
only loopback and `FMD_TRUSTED_PROXIES` peers (403 `forbidden`, reason
`untrusted_peer`, otherwise), serves only the `FMD_PUBLIC_ORIGIN` host (421
`misdirected_request`), and refuses state-changing requests and `/ws`
upgrades whose `Origin` is not its own (403 `forbidden`, reason
`cross_origin`). **Scripts are unaffected** as long as they go through the
proxy: curl and HTTP libraries send no `Origin` header. `$BASE` below is
then your proxy URL — `http://localhost:8080` for the bundled compose
(loopback only), or e.g. `https://fmd.example.com` behind SSO (scripts
then need the SSO's own non-interactive credentials, see
REVERSE-PROXY.md). The process twin also answers on
`http://localhost:3000` from its own machine. Setup and SSO recipes:
[REVERSE-PROXY.md](REVERSE-PROXY.md).

Send the key on every request:

```bash
TOKEN=e2e00000000000000000000000000000000000000000000000000000000cafe
BASE=http://localhost:8080   # the bundled compose proxy; the process twin's own machine may use http://localhost:3000

curl -H "Authorization: Bearer $TOKEN" "$BASE/api/modules"
```

### The one auth mode: open + API key (*arr auth-None semantics)

| API token | Effective behavior |
| --- | --- |
| active (always, once generated) | **Open deployment** — every `/api` route, state-changing POSTs included, and `/ws` answer without a credential (the SPA works login-free; front the app with a reverse proxy when you need a human gate). Scripts send the Bearer key, which is accepted everywhere. |

Facts that matter to scripts:

- `Authorization: Bearer <token>` is accepted on **every** `/api` route and the
  `/ws` upgrade (`?token=` query param works for browser WS clients that cannot
  set headers).
- A wrong key never locks you out (open is open) — it simply does not
  authenticate: the request is served as anonymous and labeled `auth="none"`.
- Verification is constant-time; the token never appears in logs, metrics or
  `GET /api/settings` (it lives only on `GET /api/settings/api-token`,
  readable by whoever can reach the app, exactly *arr's auth-None semantics —
  your reverse proxy owns that read in gated deployments).
- `/healthz` and `/readyz` are plain reads (Docker healthchecks), reachable
  from any peer (exempt from the network guard).
- **Secrets are write-only** (BREAKING, v0.5): `GET /api/settings` and
  `/api/modules` report `proxy.passSet` / `webhook.secretSet` booleans, never
  the proxy password or the webhook signing secret. On `PUT`, omit `pass` /
  `secret` to keep the stored value (`""` clears it); a stored proxy password
  is kept only while `host` and `user` are unchanged.
- **Secrets are sealed at rest** (v0.7): the proxy passwords, the per-site
  cookie strings and the webhook signing secret are stored in `app.db` as
  AES-256-GCM `enc1.` values, keyed by `FMD_WEB_SECRET` when it is set, else
  by a generated `<dataDir>/secret.key` (0600), with their own HKDF purpose
  (never the account-field key) and bound to their field. Older plaintext
  values are sealed at the first boot. Additive `proxy.passState` /
  `webhook.secretState`: `set`, `unset` or `sealed-unreadable` (stored, but
  no key opens it — saves that omit the field keep it; restoring the key
  brings it back). See the runbook's Backup / restore table.
- `fmd_http_requests_total{auth="none|token",…}` in `/api/metrics`
  counts every request by how it authenticated.

### Upgrading from password auth (BREAKING)

Instances that had a password set upgrade to token-only auth:
`FMD_WEB_PASSWORD` is no longer read, `POST /api/auth/login` is gone
(404), and old session cookies are ignored. The API token continues to
work unchanged — same value, same Bearer spelling. Humans who relied on
the password gate should front the app with a reverse proxy (see above).

## Cookbook

All examples assume `$BASE` and `$TOKEN` from above. Outputs are trimmed; the
full executed log with responses is [evidence-api-scripting.md](evidence-api-scripting.md).

### Health / ready / metrics

```bash
curl -s "$BASE/healthz" | jq .           # liveness — never gated
curl -s "$BASE/readyz" | jq .            # readiness (D20 bootstrap gate)
curl -s -H "Authorization: Bearer $TOKEN" "$BASE/api/metrics" | grep '^fmd_http_requests_total'
```

### Modules — list and filter

```bash
curl -s -H "Authorization: Bearer $TOKEN" "$BASE/api/modules" \
  | jq '{count, first: .modules[0] | {id, name, category, enabled}}'

# category filter (jq — the site-picker facet server-side is per-catalog browse)
curl -s -H "Authorization: Bearer $TOKEN" "$BASE/api/modules" \
  | jq '[.modules[] | select(.category=="English")] | length'

# a site's own settings (Settings → Sites → Configure): one entry per option
curl -s -H "Authorization: Bearer $TOKEN" "$BASE/api/modules" \
  | jq '.modules[] | select((.options | length) > 0) | {name, options: [.options[] | {name, caption, kind, defaultValue, items}]}'
```

`options[].caption` is the label the site module gives the option (for example
`"Server preference:"` for MangaKatana's `svrpref`); it is `""` when the module
gives none, so show `name` then, as FMD2 does. A combobox option (`items`)
stores the item's index, not its text.

### Browse — latest and search (FMD2 filter panel)

```bash
MOD=e2ee000000000000000000000000ca7a    # a module id (32-hex)

curl -s -H "Authorization: Bearer $TOKEN" "$BASE/api/catalog/$MOD/latest?limit=20" | jq .
curl -s -H "Authorization: Bearer $TOKEN" "$BASE/api/catalog/$MOD/search?q=alpha&limit=20" | jq .

# genre multi-select: any|all join, excludes (!-genres parity)
curl -s -H "Authorization: Bearer $TOKEN" \
  "$BASE/api/catalog/$MOD/search?genres=Action,Comedy&genresMode=all&limit=20" | jq .
curl -s -H "Authorization: Bearer $TOKEN" \
  "$BASE/api/catalog/$MOD/search?genres=Action&genresExclude=Drama&limit=20" | jq .
```

Cursor pagination: every non-last page carries `nextCursor` — feed it back as
`?cursor=…` until a page comes back without one. This holds for `latest`, `title`
and `search` alike (`latest`/`title` also take `?page=`; a `cursor` wins over `page`).
Through 0.5.0, `latest`/`title` ignored `?cursor=` and served page 1 again — a script
following the cursor looped forever.

```bash
# walk a whole catalog, 200 rows per request
CUR=; while :; do
  P=$(curl -s -H "Authorization: Bearer $TOKEN" "$BASE/api/catalog/$MOD/latest?limit=200${CUR:+&cursor=$CUR}")
  echo "$P" | jq -r '.entries[].title'
  CUR=$(echo "$P" | jq -r '.nextCursor // empty'); [ -z "$CUR" ] && break
done
```

### All-sites union search (scoped)

```bash
curl -s -H "Authorization: Bearer $TOKEN" "$BASE/api/search?q=alpha&limit=20" \
  | jq '{scope, titles: [.entries[].title], warnings}'
```

Fans out over every installed catalog; failed sites surface in `warnings`
(typed partial state — a union search never fails wholesale). Repeated
identical pages are served from a short-TTL (30 s) cache.

The union search pages the same way (`?cursor=` from `nextCursor` until it is
absent): every row is served exactly once and the walk ends. The cursor is a
short opaque id (`w1.…`, the same size for any number of sites) for a position
the server keeps for 30 minutes. If that position is gone (expired, server
restarted) or a site's catalog was re-installed since the walk started, the
next page answers `409` with `details.reason: "restart_search"`
(`details.cause`: `cursor_expired` or `catalog_changed`): run the search again
from its first page. Through 0.6.0 a long walk could serve rows again and
repeat its cursor, so a script following it looped forever; cursors issued
before 0.7 are a typed 400 — start the search again.

A page deep in a walk costs about the same as the first page: each catalog
resumes right after the last row it served instead of skipping past every row
before it. Before 0.7 every page was slower than the one before it (about 2.5×
slower by page 900), so a walk over a few hundred thousand matches took more
than an hour. With `q`, each page still scores every match of each catalog,
because relevance depends on the query, so a broad query (`q=the`) costs more
per page than a narrow one at any depth.

```bash
# walk every all-sites match, restarting once if the position goes stale
CUR=; while :; do
  P=$(curl -s -H "Authorization: Bearer $TOKEN" --get "$BASE/api/search" \
        --data-urlencode "q=one piece" --data "limit=100" ${CUR:+--data-urlencode "cursor=$CUR"})
  if [ "$(echo "$P" | jq -r '.error.details.reason // empty')" = restart_search ]; then CUR=; continue; fi
  echo "$P" | jq -r '.entries[] | "\(.siteName)\t\(.title)"'
  CUR=$(echo "$P" | jq -r '.nextCursor // empty'); [ -z "$CUR" ] && break
done
```

`facets[].count` is the number of matches in that site's catalog, counted
before duplicates are merged: a site can list the same series under several
links (title spelled with another case or apostrophe), and the walk serves one
row per site and title. So a site's facet count can be a little higher than
the rows a full walk returns for it (MangaKakalot `q=the`: 10 390 vs 10 125).
Use it to compare sites, not to count rows.

**Scope** (D1 §2): `?scope=preferred` narrows to the preferred-sites
allowlist (facets render in its canonical order); an explicit `?sites=`
list (repeated or comma-separated params) is the tightest scope and wins
over the named one — unknown ids are a typed 400 naming them. The response
echoes the effective `scope`. The default (`all`) is answered from the
local index with **zero network** — catalog-less sites surface in
`excluded`, never a live scrape.

```bash
curl -s -H "Authorization: Bearer $TOKEN" "$BASE/api/search?q=alpha&scope=preferred" | jq '.scope'
curl -s -H "Authorization: Bearer $TOKEN" "$BASE/api/search?q=alpha&sites=<id1>&sites=<id2>" | jq '.scope'
```

**Order** — one relevance order over the whole walk, not just within a page.
Rows are ranked by: how the title matches `q` (`relevance.tier`: `exact`, then
`prefix`, `word-boundary`, `substring`, and `filter` for rows matched only through
summary, genres or alternative titles), healthy rows before de-prioritized ones
(`relevance.deprioritized`: no chapters, or status "Updating"), more chapters
first, then site name, site id, title and link. Concatenating every page gives
that order: a later page never serves a row that outranks one on an earlier page,
and the same query and filters always give the same sequence. Through 0.6.0 each
page was ordered but the walk was not, so an exact-title match on one site could
first appear several pages in, behind summary-only matches from the others.

### Preferred sites — the global allowlist

```bash
# Read the ordered allowlist (canonical order — fixes scope ordering,
# picker presentation order, duplicate-title resolution order):
curl -s -H "Authorization: Bearer $TOKEN" "$BASE/api/preferred-sites" | jq '.sites'

# Replace it wholesale (the one write surface; the submitted order IS
# the next canonical order; unknown ids are a typed 400 naming them):
curl -s -X PUT -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"sites": ["<id1>", "<id2>"]}' "$BASE/api/preferred-sites" | jq '.sites'
```

`GET /api/modules` rows carry `preferred: true` for members (joined live
per read). A PUT bumps the search cache generation so scoped pages never
serve a stale allowlist.

### Manga info — by id or open-by-URL

```bash
curl -s -X POST -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"moduleId": "'$MOD'", "url": "https://example.org/manga/alpha-quest"}' \
  "$BASE/api/info" | jq '{title, numChapter, chapters: (.chapterNames | length)}'

# open-by-URL: the module is resolved by RootURL host (M14 parity)
curl -s -X POST -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"url": "https://example.org/manga/alpha-quest"}' "$BASE/api/info" | jq '{moduleId, title}'
```

### Enqueue downloads

```bash
# single chapter
curl -s -X POST -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"moduleId":"'$MOD'","mangaUrl":"https://example.org/manga/alpha-quest",
       "chapterLink":"https://example.org/manga/alpha-quest/ch/1"}' \
  "$BASE/api/jobs/download" | jq '{id: .job.id, state: .job.state}'

# chapterLink may be absolute (as above) or the host-relative form /api/info
# lists ("/manga/alpha-quest/ch/1"). Links are stored host-relative like FMD2
# does (scheme, host and port removed — http/https, www., any case or port),
# so every form names ONE chapter (no second download); the host comes back
# from the manga URL when it downloads. That holds for ANY host: an absolute
# chapterLink on another host (http://10.0.0.1/x) is fetched from the manga's
# own host (/x there), never from the host you wrote (FMD2 RemoveHostFromURL;
# in 0.6.0 and earlier the outbound policy refused such a link).
# mangaTitle / chapterName are optional — omitted, they come from the site's
# info (the series title and the chapter's name in its list).

# add-as-stopped (cbAddAsStopped parity) — queues held until resume
curl -s -X POST -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"moduleId":"'$MOD'","mangaUrl":"…","chapterLink":"…/ch/2",
       "idempotencyKey":"my-script-1","paused":true}' \
  "$BASE/api/jobs/download" | jq '{id: .job.id, state: .job.state, paused: .job.paused}'

# custom save-to directory (edSaveTo parity) — RELATIVE to the library root;
# an absolute or escaping ("../…") value is a 400 validation_error
… -d '{"…","idempotencyKey":"my-script-2","saveTo":"manual/one-shots"}' …

# batch download-all — ONE request per manga; REQUIRED idempotencyKey
curl -s -X POST -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"moduleId":"'$MOD'","mangaUrl":"…","mangaTitle":"Alpha Quest",
       "chapters":"all","idempotencyKey":"batch-1"}' \
  "$BASE/api/jobs/download/batch" | jq '{created: (.jobs | length), states: [.jobs[].state]}'
```

Idempotency: replaying the same key with the same payload returns the original
job; the same key with a DIFFERENT payload is a `409`.

One live job per chapter: creating (or resuming/retrying) a chapter that already
has a queued/running/retry job returns that job (`200`) instead of a duplicate.
No re-downloads: a FINISHED chapter (a done job, or its library file on record)
is fetched again only with `"redownload": true` (or the `redownload` action on
its done job); otherwise the response is its newest done job, or a `409` with
`details.reason: "already_downloaded"` when that job is no longer retained.
Presence in the downloaded-chapters ledger alone does not block: like FMD2, the
ledger is written when a chapter is requested, not when it finishes. Retry or
resume of a failed/cancelled job re-fetches its chapter unless a LATER job
finished it. A favorite's auto-download job (its payload carries the
favorite's `mangaKey`) is retried or resumed with the favorite's CURRENT
save-to, so fixing a favorite's save-to applies to its failed chapters. The
batch endpoint lists such chapters in `skipped` instead. Job reads (`GET
/api/jobs`, `GET /api/jobs/<id>`, WS snapshots) carry the job's
`idempotencyKey`.

### Job actions and polling

```bash
curl -s -H "Authorization: Bearer $TOKEN" "$BASE/api/jobs?state=queued&limit=20" | jq .
curl -s -H "Authorization: Bearer $TOKEN" "$BASE/api/jobs/<id>" | jq .

# one typed union: pause | resume | retry | redownload | enable | disable
curl -s -X POST -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"type":"pause"}' "$BASE/api/jobs/<id>/action" | jq '.job.state'
curl -s -X POST -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"type":"redownload"}' "$BASE/api/jobs/<id>/action" | jq '.job.state'

# delete ± data (?data=true also removes the packed artifact)
curl -s -X DELETE -H "Authorization: Bearer $TOKEN" "$BASE/api/jobs/<id>?data=false" | jq .
```

### Polling vs WS subscribe

Poll `GET /api/jobs` for snapshots; subscribe to `/ws` for live events:

```bash
# websocat one-liner (token via query param — browsers/CLI clients cannot set headers)
websocat "${BASE/http/ws}/ws?token=$API_TOKEN"
# then send: {"type":"hello"}

# node (header form preferred)
BASE="$BASE" node -e '
  const WebSocket = require("ws");
  const ws = new WebSocket(process.env.BASE.replace(/^http/, "ws") + "/ws",
    { headers: { authorization: `Bearer ${process.env.API_TOKEN}` } });
  ws.on("open", () => ws.send(JSON.stringify({ type: "hello" })));
  ws.on("message", (d) => console.log(String(d)));
'
```

Frames: `{type:"event", id, job, epoch, replay?}` job snapshots,
`{type:"notice", id, notice:{event, data}, epoch, replay?}` operator notices
(`chapter.new` / `job.failed` — the webhook payloads, see Webhook below),
`{type:"gap", fromId, toId}` after a slow-consumer drop, `{type:"resync"}` when
your cursor cannot be reconstructed — refetch state over REST. Frames are
additive like the webhook payloads: a later version may add fields to any
frame or job snapshot, and new frame `type`s, so ignore what you do not know.
**Reconnect/
backfill**: on reconnect send
`{"type":"hello","lastEventId":"<last seen id>","epoch":"<that frame's epoch>"}`
— the hub replays EXACTLY the missing tail (bounded ring: 1000 events / 15 min
per job). Every other hello is answered with `resync` followed by the full
buffered tail: no cursor (a first connect), a cursor without an epoch or from
another epoch (the server restarted — ids restart at 1 with each epoch), or a
window beyond the ring. Replayed frames carry `replay: true`; live ones don't.
Event ids are hub-global and strictly increasing within one epoch — store the
id AND epoch of the last frame you handled. Snapshots are idempotent: apply
one only if its `updatedAt` is not older than the row you hold (`updatedAt`
strictly increases with every write to a job, so it doubles as the row's
version). Deletes and retention prunes have no snapshot: live connections get a
`resync`, and a later hello with a cursor from before the delete resyncs too.

### Favorites

```bash
curl -s -X POST -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"moduleId":"'$MOD'","url":"https://example.org/manga/alpha-quest",
       "title":"Alpha Quest","autoDownload":true}' \
  "$BASE/api/favorites" | jq '.favorite'

# check one favorite (immediate DoCheck cycle) — note the URL-ENCODED favorite id
FID=$(curl -s -H "Authorization: Bearer $TOKEN" "$BASE/api/favorites" | jq -r '.favorites[0].id')
curl -s -X POST -H "Authorization: Bearer $TOKEN" \
  "$BASE/api/favorites/$(python3 -c "import urllib.parse,sys;print(urllib.parse.quote(sys.argv[1],safe=''))" "$FID")/check" \
  | jq '{currentChapter: .favorite.currentChapter, queuedDownloads, newChapters: (.newChapters|length)}'

# batch check-all (the scheduler's manual trigger)
curl -s -X POST -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"scope":"all"}' "$BASE/api/favorites/check" | jq '.results'

curl -s -H "Authorization: Bearer $TOKEN" "$BASE/api/favorites" \
  | jq '.favorites[] | {title, unseenCount, newChapterCount, autoDownload}'
# unseenCount   = this favorite's unseen Inbox arrivals (Seen / Caught up clear it; the UI badge)
# newChapterCount = new chapters found by the LAST check (the next check resets it)

# favorites whose last check failed — lastCheckFailure is present only then:
# {at, cause, message}; cause is the typed cause (network | antibot | proxy | …,
# null when unknown). The next successful check removes it; lastCheck stays the
# last SUCCESSFUL check. GET /api/triage lists the same rows as checkFailures.
curl -s -H "Authorization: Bearer $TOKEN" "$BASE/api/favorites" \
  | jq '.favorites[] | select(.lastCheckFailure) | {title, lastCheck, lastCheckFailure}'

# import (one row; loop your FMD2 export)
curl -s -X POST -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"moduleId":"'$MOD'","url":"…","title":"Alpha Quest (imported)"}' \
  "$BASE/api/favorites/import" | jq '.favorite'
# re-importing an existing favorite that is deleted or transferred away while
# the import fetches it → 409 conflict, nothing written (the row stays gone)
```

### Inbox — new-chapter arrivals (paged)

```bash
# whole view (no limit → every row, no nextCursor)
curl -s -H "Authorization: Bearer $TOKEN" "$BASE/api/inbox?view=new" | jq '{newCount, n: (.entries|length)}'

# paged: follow nextCursor until a page comes back without one
CURSOR=""
while :; do
  PAGE=$(curl -s -G -H "Authorization: Bearer $TOKEN" "$BASE/api/inbox" \
    --data-urlencode view=new --data-urlencode limit=50 \
    ${CURSOR:+--data-urlencode "cursor=$CURSOR"})
  echo "$PAGE" | jq -r '.entries[] | "\(.mangaTitle) — \(.chapterLabel)"'
  CURSOR=$(echo "$PAGE" | jq -r '.nextCursor // empty')
  [ -z "$CURSOR" ] && break
done
```

The cursor is a keyset over the view's sort order (`new`: newest
detection first; `archive`: newest acknowledgment first), so it is
stable while you page: chapters detected (or acknowledged) meanwhile
sort ahead of it and never repeat or shift later pages; a row that
leaves the view is simply absent. A cursor only works with the view
that issued it (400 otherwise). `limit` is 1–500.

### Import from FMD2 (the desktop app's own files)

Two phases: `analyze` parses the upload read-only and returns a preview
(favorites by site, unmapped catalog ids, mappable settings, detected
credential FIELDS — never values) plus a token; `apply` performs the
confirmed import. Credentials are opt-in (`credentials: [...]`) and default
OFF. Re-running apply on the same data is idempotent — favorites upsert by
module id + canonical URL, never duplicate.

```bash
# phase 1 — multipart: favorites.db / downloadedchapters.db / settings.json /
# modules.json / config.json, or a zip of the FMD2 data dir (100MB/file cap)
curl -s -X POST -H "Authorization: Bearer $TOKEN" \
  -F 'file=@favorites.db' -F 'file=@settings.json' \
  "$BASE/api/import/fmd2/analyze" > /tmp/preview.json
jq '{favorites: .favorites.importable, unmapped: .favorites.unmappedSiteIds,
     settings: [.settings.mappable[].key], token: .analyzeToken}' /tmp/preview.json

# phase 2 — the token from analyze (no re-upload); pick selections
curl -s -X POST -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"token":"'"$(jq -r .analyzeToken /tmp/preview.json)"'",
       "favorites":true,
       "settings":["proxy","performance","favorites-scheduler"],
       "credentials":[]}' \
  "$BASE/api/import/fmd2/apply" \
  | jq '{created: .favorites.created, updated: .favorites.updated,
         skipped: (.favorites.skipped|length),
         notImported: (.settings.notImportable|length)}'
```

### Library — finalized chapters

```bash
curl -s -H "Authorization: Bearer $TOKEN" "$BASE/api/library?limit=50" \
  | jq '{files: [.files[] | {id, manga, fileName, bytes}], nextCursor}'

# next page: the previous page's nextCursor (absent on the last page)
curl -s -H "Authorization: Bearer $TOKEN" "$BASE/api/library?limit=50&cursor=$CUR" | jq .

FID=<file id>
curl -s -H "Authorization: Bearer $TOKEN" "$BASE/api/library/$FID/file" -o chapter.zip
```

Per title (the manga page's Files section), every chapter in the downloaded list
has a `state`: `downloaded` (its file is at the recorded path), `missing` (this
server recorded a file, but it is not there), or `ledger_only` (marked
downloaded, but this server never recorded a file for it — an FMD2 history
import, a transfer from another site, a new chapter a favorites check found
(it enters the list when it is found, as in FMD2), or a chapter still queued). FMD2 shows a
`ledger_only` chapter as downloaded: it reads the downloaded list, never the disk.

```bash
curl -s -H "Authorization: Bearer $TOKEN" --get "$BASE/api/library/title-files" \
  --data-urlencode "moduleId=$MOD" --data-urlencode "url=https://example.org/manga/alpha-quest" \
  | jq '[.files[] | {chapterLink, state, path}]'
```

Keep following `nextCursor` until a page comes back without one; do not stop on a
short page. `?filter=missing` checks at most 5000 rows on disk per request, so one
of its pages can be short or even empty and still carry `nextCursor`.

### Sync triggers

```bash
curl -s -X POST -H "Authorization: Bearer $TOKEN" "$BASE/api/sync/modules" | jq .
curl -s -X POST -H "Authorization: Bearer $TOKEN" "$BASE/api/sync/catalog/$MOD" | jq .
curl -s -X POST -H "Authorization: Bearer $TOKEN" "$BASE/api/sync/catalog/all" | jq .
```

The sync calls block until the sync settles (progress streams over `/ws`). The
status tells the truth (through 0.5.0 a failed sync answered `200 {"ok":true}`):

| Call | 200 | Failure |
| --- | --- | --- |
| `sync/modules` | the sweep summary (broken upstream files are tolerated and listed in `summary.failures`) | `502 upstream_error` — the fetch or validation failed |
| `sync/catalog/<id>` | `result.state` is `updated` or `unchanged` | `404 not_found` (`details.reason: "no_catalog"`) when FMD2-DB has no catalog for the site; `502 upstream_error` for any other failure. Both carry the outcome in `details.result` |
| `sync/catalog/all` (re-syncs the catalogs already installed; it never installs new ones) | every installed catalog `updated`/`unchanged` | `502 upstream_error` when ANY catalog failed; `details.results` lists every outcome (the successful ones are installed) |

### Errors

Every non-2xx answer is the one envelope `{"error":{"code","message","details?"}}`.
A request the server cannot read is a client error: malformed JSON, an empty body
sent as `application/json`, or an unsupported `Content-Type` (for example a form
post) is `400 bad_request` with `details.reason` naming the parser refusal
(`FST_ERR_CTP_INVALID_JSON_BODY`, `FST_ERR_CTP_EMPTY_JSON_BODY`,
`FST_ERR_CTP_INVALID_MEDIA_TYPE`). A JSON body over the 1 MiB limit is the same
`400 bad_request` (`FST_ERR_CTP_BODY_TOO_LARGE`), like an FMD2 import file over its
100 MB cap; the API never answers 413. Every `POST`/`PUT`/`DELETE` in the OpenAPI
document declares this 400. Through 0.5.0 these were `500 internal_error`.

### Webhook — the ONE outbound notification surface

One generic JSON POST destination, zero per-channel adapters: if you
want pings in a chat or push app, run a small receiver that bridges
from this webhook — that translation is yours, not this app's.

```bash
# Configure (url + optional secret + per-event-class toggles). The secret is
# write-only: responses say `"secretSet":true`; omit `secret` on later PUTs to
# keep it, send "" to make deliveries unsigned. Changing the `url` without a
# `secret` drops the stored one (a new destination is never signed with the
# old receiver's secret): send the secret again with a new url.
curl -s -X PUT -H "Authorization: Bearer $TOKEN" "$BASE/api/settings/webhook" \
  -H 'content-type: application/json' \
  -d '{"url":"https://receiver.example/hook","secret":"signing-secret",
       "events":{"chapterDownloaded":true,"chapterNew":true,"favoritesDigest":true,
                 "failureDigest":true,"jobFailed":true,"health":true}}' \
  | jq .webhook   # (the response is the settings snapshot: {"url":…,"secretSet":true,"events":{…}})

# Test-send (one awaited delivery, honest report back)
curl -s -X POST -H "Authorization: Bearer $TOKEN" "$BASE/api/settings/webhook/test" | jq .
# {"delivered":true,"attempts":1,"status":204}
```

Each class can also be switched on or off in Settings → Webhook.

Event classes (the `event` field every envelope carries):

- `chapter.downloaded` — fires **individually** per finalized chapter
  (manga, chapter link, file path/bytes/format, job id).
- `favorites.digest` — ONE summary per completed SCHEDULED check sweep
  (`favoritesChecked`, `newChaptersFound`, `downloadsQueued`,
  `checkFailures`). Only the scheduler's sweeps emit it: a manual check
  (`POST /api/favorites/:id/check`, the batch `POST /api/favorites/check`)
  answers with its own results and fires `chapter.new`, never a digest.
- `failure.digest` — per-SITE coalesced failures of SCHEDULED checks
  (manual checks report theirs in the response): a dead site
  with 50 favorites produces ONE entry per 15-minute window (with
  `failureCount`, affected-favorite count + sample, first/last error),
  never 50 notifications. Toggle: `failureDigest`. An open window is
  persisted (app_settings `webhook.failureDigestWindows`) and survives a
  restart, upgrade or crash exactly like `job.failed`'s: re-armed for its
  remaining time, or delivered right after boot if it closed while the
  app was down — at most once. If `app.db` cannot record the close (the
  database is down when the window ends), the entry is held, not sent:
  the close is retried every 60 s, and the boot after a repair delivers
  it otherwise — still once.
- `chapter.new` — ONE per favorites check that found new chapters
  (scheduler sweep, check-now or batch check), listing them. Fired when
  the chapters enter the inbox, so each chapter is announced once. It is
  grouped per series, not per sweep: a sweep that finds new chapters for
  30 series sends 30 POSTs (plus the one `favorites.digest`). Chapters
  found while the toggle is off are not replayed when it is turned back
  on (the inbox still has them). Toggle: `chapterNew`.
- `job.failed` — terminal download failures, coalesced per SITE: the
  window opens on the site's first terminal failure and closes 15
  minutes later with ONE notice (count per kind and per typed
  `failureCause`, a 5-job sample, first/last error). A dead site failing 40 chapters is one notice, not
  40. Toggle: `jobFailed`. An open window is persisted (app_settings
  `headless.jobFailedWindows`) and survives a restart, upgrade or crash:
  the next boot re-arms it for its remaining time, or delivers it right
  away if it closed while the app was down — at most once (the stored
  window is cleared before the send).
- `health.degraded` / `health.recovered` — scheduled favorites checks
  stopped, and started again. ONE `health.degraded` when an episode
  opens and ONE `health.recovered` when it closes, nothing in between
  however long it lasts. `data.cause` is:
  - `db_unavailable` — 3 scheduler passes in a row (≈ 2 min; the
    scheduler retries every 60 s) could not read the favorites from
    `app.db`, including reads that fail from the first pass after boot.
    Recovered on the first pass that reads them again. If `app.db`
    cannot be opened at all, the process exits at boot and sends no
    webhook: watch the container's restarts instead.
  - `scheduler_stalled` — favorites are scheduled but no scheduled check
    has started for 3 × the shortest interval + the jitter (the same
    condition as `fmd_favorites_scheduler_stalled` and the `… looks
    stalled` log line). Recovered when the next scheduled check starts.
    A stall that comes with failing reads is the `db_unavailable`
    episode, never a second one: when the watchdog fires after only 1–2
    failed passes, the verdict waits until the streak reaches 3 (it
    joins the database episode) or a pass reads again without starting
    a check (then it is a stall of its own).

  `health.degraded` carries `since` (when the condition began),
  `detectedAt`, `message`, `failedPasses` and, for a stall, `lastCheckAt`
  and `thresholdMs`; `health.recovered` carries the same `since`,
  `recoveredAt` and `durationMs`. An open episode is persisted in the
  data-dir file `health-episodes.json` (written atomically; deliberately
  NOT in `app.db`, which may be what failed): a restart inside it sends
  no second `health.degraded`, and the recovery after the restart — the
  first pass that reads the favorites again, or the first scheduled
  check — sends the one `health.recovered`, even when `app.db` could not
  be written during the outage. A stall episode also ends when no
  favorite is scheduled any more (all disabled or removed, interval 0).
  Only when the data dir itself is unwritable does an episode live in
  memory alone. Not published on `/ws`. Toggle: `health`
  (Settings → Webhook "Scheduled checks stopped or recovered").

`chapter.new` example:

```json
{
  "event": "chapter.new",
  "sentAt": "2026-12-28T09:00:04.512Z",
  "data": {
    "moduleId": "a1b2c3d4e5f6a7b8a1b2c3d4e5f6a7b8",
    "siteName": "ExampleScans",
    "mangaKey": "a1b2c3d4e5f6a7b8a1b2c3d4e5f6a7b8https://example.org/manga/alpha-quest",
    "mangaUrl": "https://example.org/manga/alpha-quest",
    "mangaTitle": "Alpha Quest",
    "detectedAt": "2026-12-28T09:00:04.501Z",
    "chapterCount": 2,
    "chapters": [
      { "chapterKey": "a1b2…|/manga/alpha-quest/ch-41", "link": "/manga/alpha-quest/ch-41", "name": "Chapter 41" },
      { "chapterKey": "a1b2…|/manga/alpha-quest/ch-42", "link": "/manga/alpha-quest/ch-42", "name": "Chapter 42" }
    ]
  }
}
```

`chapters` is capped at 100 entries; `chapterCount` is always exact.
`chapterKey` is the inbox identity — pass it to `POST /api/inbox/ack`
to mark the chapter seen from your receiver.

Chapter links (`link` here, `chapterLink` in `chapter.downloaded` and
`job.failed`, and the link part of `chapterKey`) are exactly what the
site module returned — FMD2 modules usually return them
**site-relative** (`/manga/alpha-quest/ch-41`), sometimes absolute. For
a clickable URL, resolve the link against `mangaUrl`
(`new URL(link, mangaUrl).href`). Never rebuild `chapterKey` from a
resolved URL: it is the moduleId and the link as given, both lowercased.

`health.degraded` example:

```json
{
  "event": "health.degraded",
  "sentAt": "2026-12-30T10:02:00.004Z",
  "data": {
    "cause": "db_unavailable",
    "since": "2026-12-30T10:00:00.000Z",
    "detectedAt": "2026-12-30T10:02:00.000Z",
    "message": "the favorites scheduler could not read the favorites from the database for 3 passes in a row: SQLITE_BUSY: database is locked",
    "failedPasses": 3
  }
}
```

`job.failed` example:

```json
{
  "event": "job.failed",
  "sentAt": "2026-12-28T09:15:00.020Z",
  "data": {
    "moduleId": "a1b2c3d4e5f6a7b8a1b2c3d4e5f6a7b8",
    "siteName": "ExampleScans",
    "windowStartedAt": "2026-12-28T09:00:00.000Z",
    "windowEndedAt": "2026-12-28T09:15:00.004Z",
    "failureCount": 7,
    "failureKinds": { "net": 7 },
    "failureCauses": { "network": 5, "policy": 2 },
    "affectedSeriesCount": 2,
    "sample": [
      {
        "jobId": "311",
        "mangaUrl": "https://example.org/manga/alpha-quest",
        "mangaTitle": "Alpha Quest",
        "chapterLink": "/manga/alpha-quest/ch-41",
        "chapterName": "Chapter 41",
        "failureKind": "net",
        "failureCause": "network",
        "error": "3 image(s) failed — #1: HTTP 503; #2: HTTP 503; #3: HTTP 503",
        "failedAt": "2026-12-28T09:00:00.000Z"
      }
    ],
    "firstError": "3 image(s) failed — #1: HTTP 503; #2: HTTP 503; #3: HTTP 503",
    "lastError": "module session failed: HTTP 503"
  }
}
```

`failureKind` is the coarse lane outcome: `net`, `pack`, `engine_oom` or
`worker_stalled`. `failureCause` is the typed SOURCE the job row
records (the same field as `GET /api/jobs`): `module_error` |
`network` | `antibot` | `engine` | `storage` | `policy`. `policy`
means fmd-web's own outbound policy refused the hop (host not
allow-listed, a private/link-local target — including a hostname whose
DNS answer is private — or the proxy host): nothing reached the site,
and the fix is configuration (`FMD_HTTP_ALLOW_HOSTS`), not the site.
`failureCauses` counts the window's failures per cause; a failure
whose row recorded no cause (rows from before the column existed)
carries no `failureCause` and is not counted there. The failed jobs
stay in `GET /api/jobs?state=failed` for retry.

Every terminal download failure ALSO writes one structured log line
immediately (not coalesced, not toggle-gated), e.g.:

```json
{"ts":"2026-12-28T09:00:00.000Z","level":"warn","msg":"download failed (net) for job 311: module session failed: HTTP 503","event":"job_failed","jobId":"311","failureKind":"net","failureCause":"network","cause":"module session failed: HTTP 503","attempts":1,"chapterLink":"/manga/alpha-quest/ch-41","mangaUrl":"https://example.org/manga/alpha-quest","mangaTitle":"Alpha Quest","module":"a1b2c3d4e5f6a7b8a1b2c3d4e5f6a7b8"}
```

Alert on `event == "job_failed"` in your log pipeline if you prefer
logs to webhooks (`failureCause` is present when the row recorded one;
`cause` is the error text, kept under its original name).

**WS counterparts.** `chapter.new` and `job.failed` are also published
on `/ws` at the same moment, with the same payload:
`{"type":"notice","id":"…","epoch":"…","notice":{"event":"job.failed","data":{…}}}`.
Notice frames share the event-id space and the backfill rules of job
events (ring key `notice:<event>`). The toggles only choose what the
webhook delivers; the WS stream always carries both.

Payloads are additive: later versions may add fields to `data` (and to the
envelope), so consumers must ignore fields they do not know. A field is never
removed or renamed without a release-note entry.

Delivery contract: fire-and-forget POST, `content-type:
application/json`, 2 retries then drop (logged — the inbox remains
the source of truth). The one exception: when every attempt failed on
the global proxy, the delivery is held (persisted, at most 100 events,
24 h each) and redelivered at most once after the proxy answers, with
its original `sentAt` (runbook § Headless alerting). With a `secret` set, every attempt
carries `X-FMD-Signature: sha256=<hex>` — the HMAC-SHA256 of the raw
request body under that secret (verify by recomputing over exactly the
bytes you received). `url: ""` is the off state.

Verifying the signature (Node; compare in constant time, over the RAW
body — never a re-serialized parse):

```js
const { createHmac, timingSafeEqual } = require('node:crypto');
const http = require('node:http');

http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const raw = Buffer.concat(chunks);
    const expected = 'sha256=' + createHmac('sha256', process.env.FMD_WEBHOOK_SECRET).update(raw).digest('hex');
    const got = String(req.headers['x-fmd-signature'] ?? '');
    const ok = got.length === expected.length && timingSafeEqual(Buffer.from(got), Buffer.from(expected));
    if (!ok) { res.writeHead(401).end(); return; }
    const { event, data } = JSON.parse(raw.toString('utf8'));
    console.log(event, data);           // forward wherever you like
    res.writeHead(204).end();
  });
}).listen(8099);
```

The same check in a shell: `printf '%s' "$BODY" | openssl dgst -sha256 -hmac "$SECRET"`.

## Reverse-proxy / scripts-first recipe

Headless/compose deployment where scripts (and/or a reverse proxy's
auth) are the consumer — this is now the ONLY deployment shape:

```yaml
# compose (env pin — the token NEVER enters the settings store)
environment:
  FMD_WEB_API_TOKEN: ${FMD_WEB_API_TOKEN}
```

- The deployment is **open behind its required proxy**: every `/api`
  route, state-changing POSTs included, and `/ws` answer without a
  credential to whoever the proxy lets through (`/healthz` + `/readyz`
  are plain reads). Scripts send the Bearer key anyway — it is accepted
  everywhere. Never configure the proxy to skip SSO because an
  `Authorization` header is present: a wrong key is served as anonymous.
- `GET /api/settings/api-token` reports `{"token":null,"envManaged":true}`
  — the UI shows "Managed via environment" and hides Regenerate.
- Without the env pin a token is still generated on first run (script
  key): read it from Settings → API or `GET /api/settings/api-token`,
  then front the app with your proxy's auth (Authelia/Authentik/
  PocketID/basic-auth) when humans need a gate — the token read is
  reachable by anyone who can reach the app, exactly *arr's auth-None
  semantics.
- Everything in this cookbook works with the token alone — that is
  exactly how the evidence run was executed.

## Key-rotation runbook (regenerate → update scripts)

1. Fetch/confirm the current key: Settings → API (copy button), or
   `GET /api/settings/api-token`.
2. Rotate:
   ```bash
   curl -s -X POST -H "Authorization: Bearer $OLD_TOKEN" \
     "$BASE/api/settings/api-token/regenerate" | jq .token
   ```
   (or the Regenerate button — confirm dialog: *"Revokes the current key
   immediately — update your scripts"*). Rotation is a script-key
   operation (*arr semantics).
3. The OLD key stops authenticating its presenter on the very next
   request; the rotation is audit-logged as
   `{"event":"audit","setting":"api_token","action":"regenerate"}` — the log
   never carries the value.
4. Update every script/env that carried the old key. Env-pinned deployments
   rotate by changing the environment instead (the endpoint refuses with
   `409` while pinned).

## Limits and notes

- One 32-byte-hex token per deployment — regenerate to rotate; there is no
  second token, expiry schedule or scoping (permanent non-goal, R2/R4).
- The token settings route is readable by whoever can reach the app
  (auth-None parity — put a proxy in front when that matters).
- **Additive enum values (clients must tolerate unknown values).** The API
  only ever widens response enums within a minor line; a strict client that
  switches exhaustively on one must keep a default branch. Added in the
  release after 0.5.0 (story 25):
  - module `availability.status` gains **`blocked`** (next to `reachable` /
    `unreachable` / `unknown`): an anti-bot page answered the site's traffic,
    so the site is alive but challenging automated access. It is a hint,
    like `unreachable`: it dims and explains, never hides or gates.
  - failed jobs carry an optional **`failureCause`** — `module_error` |
    `network` | `antibot` | `engine` | `storage` | `policy` — set where the
    failure happened (also on `GET /api/triage` rows, `null` for rows failed
    before it existed). `policy` means this server's own outbound policy
    (the `FMD_HTTP_ALLOW_HOSTS` allow-list, the private-address guard or a
    proxy host not on the list) refused the request before anything was
    sent: fix the configuration, not the site. Triage files it under
    `engine_fault`.
  - `failureCause` is WHERE the failure happened; the triage `cause`
    group is what to DO about it, read from the error text as well, so
    the two can differ for one job. A `network` failure whose error is an
    HTTP 403 (or names a challenge / Cloudflare / DDoS-Guard) is grouped
    under `antibot`; an HTTP 429 under `throttled`. Neither surface can
    tell a removed or mistyped chapter from a block: a site answering 403
    for a chapter that does not exist shows as `network` on the job row
    and `antibot` in triage — open the chapter link to check.

```bash
# failed jobs by cause
curl -s -H "Authorization: Bearer $TOKEN" "$BASE/api/jobs?state=failed&limit=100" \
  | jq '[.jobs[] | .failureCause // "unknown"] | group_by(.) | map({(.[0]): length}) | add'
```
