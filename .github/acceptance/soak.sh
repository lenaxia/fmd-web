#!/usr/bin/env bash
# soak.sh — the hands-off soak of the 1.0 acceptance battery (job `soak` in
# .github/workflows/acceptance.yml): the app follows one series on the
# OFFLINE mock site (e2e/prep.mjs + e2e/mock-upstream.mjs — no live site
# traffic), the favorites scheduler runs every INTERVAL minutes, a new
# chapter is published every 2.5 intervals and the app is restarted
# (SIGTERM drain) at 1/3 and 2/3 of the run. Generalised from the dry run's
# 10.5-minute sweep.sh (story 32).
#
# Asserted at the end (each failure is a ::error:: line; exit 1 if any):
#   - every published chapter → exactly ONE download job (done), ONE library
#     file, ONE `chapter.new` entry and ONE `chapter.downloaded` webhook;
#     no job for the chapters that existed before the follow (no backlog);
#   - the mock served each page container and each image of a published
#     chapter exactly once (nothing fetched twice, nothing re-downloaded);
#   - the startup check after each restart ran and found 0 new chapters;
#   - one `favorites.digest` per scheduled sweep (≥ the run length divided
#     by interval + max jitter, minus one; the startup check after each
#     restart is not counted), none with check failures;
#   - every webhook delivery carries an X-FMD-Signature that verifies
#     (HMAC-SHA256 of the raw body under HOOK_SECRET);
#   - no error/fatal line in the app log;
#   - app memory at the end < 1.5× the sample after the first sweep.
#
# Env: BASE MOCK (host-side mock, for /_stats) UPSTREAM (fixture tree) MOCK_BASE
#      (the mock as the app sees it) HOOK_URL HOOK_SECRET HOOK_LOG (host path)
#      MINUTES INTERVAL RESTART_CMD MEM_CMD (prints e.g. "52.1MiB / 15GiB")
#      LOGS_CMD (prints the app log) OUT (artifact dir)
set -uo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
. "$HERE/lib.sh"
: "${MOCK:?}" "${UPSTREAM:?}" "${MOCK_BASE:?}" "${HOOK_URL:?}" "${HOOK_SECRET:?}" "${HOOK_LOG:?}"
: "${MINUTES:?}" "${INTERVAL:?}" "${RESTART_CMD:?}" "${MEM_CMD:?}" "${LOGS_CMD:?}" "${OUT:?}"
mkdir -p "$OUT"
D=$(( MINUTES * 60 )) I=$(( INTERVAL * 60 )) P=$(( INTERVAL * 150 ))
FAIL=0
err() { echo "::error::soak: $*"; FAIL=1; }
pass() { echo "PASS $*"; }

wait_ready 180 || exit 1
TOKEN=$(api_token) && export TOKEN || exit 1
MOD=$(api "$BASE/api/modules" | jq -er '.modules[0].id') || exit 1
MANGA="$MOCK_BASE/manga/alpha-quest"
api -X PUT "$BASE/api/settings/webhook" -d "$(jq -n --arg url "$HOOK_URL" --arg secret "$HOOK_SECRET" \
  '{url:$url,secret:$secret,events:{chapterDownloaded:true,favoritesDigest:true,failureDigest:true,chapterNew:true,jobFailed:true}}')" >/dev/null || exit 1
api -X PUT "$BASE/api/settings/favorites" -d "{\"intervalMinutes\":$INTERVAL,\"checkAtStartup\":true}" >/dev/null || exit 1
curl -fsS "$MOCK/_stats" > "$OUT/mock-stats-t0.json" || exit 1
T0=$(date +%s)
T0ISO=$(date -u -d "@$T0" +%FT%TZ)
api -X POST "$BASE/api/favorites" -d "$(jq -n --arg m "$MOD" --arg u "$MANGA" '{moduleId:$m,url:$u,title:"Alpha Quest",autoDownload:true}')" >/dev/null || exit 1
log "soak: following $MANGA (module $MOD); ${MINUTES} min, interval ${INTERVAL} min, T0=$T0ISO"

# memory sampler (own background PID, stopped below)
mem_mib() {
  awk '{ v=$1; n=v+0; if (v ~ /GiB/) n*=1024; else if (v ~ /KiB/) n/=1024; else if (v ~ /kB/) n/=1000; else if (v ~ /MB/) n*=1; else if (v ~ /GB/) n*=1000; printf "%.1f\n", n }'
}
( while :; do echo "$(date +%s) $(eval "$MEM_CMD" 2>/dev/null | mem_mib)" >> "$OUT/mem.txt"; sleep 30; done ) &
SAMPLER=$!

# event schedule: publications every P s while ≥ 2 intervals remain; restarts at D/3 and 2D/3
EVENTS=()
n=4
for (( t = P; t <= D - 2 * I - 60; t += P )); do EVENTS+=("$t publish $n"); n=$(( n + 1 )); done
EVENTS+=("$(( D / 3 )) restart" "$(( 2 * D / 3 )) restart")
mapfile -t EVENTS < <(printf '%s\n' "${EVENTS[@]}" | sort -n -s -k1,1)
PUBLISHED=()
RESTARTS=()

at() { local s=$(( T0 + $1 - $(date +%s) )); (( s > 0 )) && sleep "$s"; return 0; }
done_jobs() { api "$BASE/api/jobs?limit=100" | jq '[.jobs[] | select(.state == "done")] | length'; }
wait_all_done() {
  local deadline=$(( $(date +%s) + 2 * I + 90 ))
  while (( $(done_jobs) < ${#PUBLISHED[@]} )); do
    (( $(date +%s) > deadline )) && { err "published chapters not all downloaded within 2 intervals (${PUBLISHED[*]})"; return 1; }
    sleep 5
  done
}

for ev in "${EVENTS[@]}"; do
  read -r t kind arg <<<"$ev"
  at "$t"
  case $kind in
    publish)
      bash "$HERE/add-chapter.sh" "$UPSTREAM" "$MOCK_BASE" "$arg" || err "publish $arg failed"
      PUBLISHED+=("$arg")
      ;;
    restart)
      # the startup check must find nothing new: everything published is downloaded first
      wait_all_done
      rt=$(date +%s)
      log "soak: restart (SIGTERM drain) at T+$(( rt - T0 ))s"
      eval "$RESTART_CMD" || err "restart command failed"
      wait_ready 180 || err "not ready after the restart"
      RESTARTS+=("$rt")
      ;;
  esac
done
at "$D"
wait_all_done
sleep 5
kill "$SAMPLER" 2>/dev/null
log "soak: run over (T+$(( $(date +%s) - T0 ))s); published: ${PUBLISHED[*]:-none}; restarts: ${#RESTARTS[@]}"

# ── evidence ──
api "$BASE/api/jobs?limit=100" > "$OUT/jobs.json"
api "$BASE/api/library?limit=100" > "$OUT/library.json"
api "$BASE/api/favorites" > "$OUT/favorites.json"
api "$BASE/api/inbox" > "$OUT/inbox.json" || true
curl -fsS "$MOCK/_stats" > "$OUT/mock-stats.json"
cp "$HOOK_LOG" "$OUT/hook.log"
eval "$LOGS_CMD" > "$OUT/app.log" 2>&1
printf '%s\n' "${RESTARTS[@]}" > "$OUT/restarts.txt"
printf '%s\n' "${PUBLISHED[@]}" > "$OUT/published.txt"
HOOKS=$(jq -s --arg t0 "$T0ISO" '[.[] | select(.t >= $t0)]' "$HOOK_LOG")

# ── assertions ──
# mock hits on <path> since T0
hits() { jq -n --arg p "$1" --slurpfile a "$OUT/mock-stats.json" --slurpfile b "$OUT/mock-stats-t0.json" '($a[0].paths[$p] // 0) - ($b[0].paths[$p] // 0)'; }
NPUB=${#PUBLISHED[@]}
(( NPUB >= 1 )) || err "no chapter was published (run too short)"
njobs=$(jq '.jobs | length' "$OUT/jobs.json")
[ "$njobs" = "$NPUB" ] && pass "jobs: $njobs == published $NPUB (no backlog, no duplicate)" || err "jobs: $njobs != published $NPUB"
nfiles=$(jq '[.files[] | select(.manga == "Alpha Quest")] | length' "$OUT/library.json")
[ "$nfiles" = "$NPUB" ] && pass "library: $nfiles files" || err "library: $nfiles files != published $NPUB"
for n in "${PUBLISHED[@]}"; do
  link="/manga/alpha-quest/ch/$n"
  j=$(jq --arg l "$link" '[.jobs[] | select(.payload.chapterLink == $l)] | map(.state) | join(",")' -r "$OUT/jobs.json")
  [ "$j" = "done" ] && pass "ch $n: one job, done" || err "ch $n: jobs [$j] (want exactly one done)"
  c=$(jq --arg l "$link" '[.[] | select(.event == "chapter.new") | .body.data.chapters[] | select(.link == $l)] | length' <<<"$HOOKS")
  [ "$c" = 1 ] && pass "ch $n: one chapter.new" || err "ch $n: $c chapter.new entries"
  c=$(jq --arg l "$link" '[.[] | select(.event == "chapter.downloaded" and .body.data.chapterLink == $l)] | length' <<<"$HOOKS")
  [ "$c" = 1 ] && pass "ch $n: one chapter.downloaded" || err "ch $n: $c chapter.downloaded webhooks"
  for page in "$UPSTREAM/site/manga/alpha-quest/ch/$n/page/"*.html; do
    p=$(basename "$page" .html)
    for path in "$link/page/$p" "$link/image/$p.jpg"; do
      h=$(hits "$path")
      [ "$h" = 1 ] || err "mock served $path $h times (want 1)"
    done
  done
done
for n in 1 2 3; do
  h=$(jq -n --arg p "/manga/alpha-quest/ch/$n/" --slurpfile a "$OUT/mock-stats.json" --slurpfile b "$OUT/mock-stats-t0.json" \
    '[$a[0].paths | to_entries[] | select((.key | startswith($p)) and .value > ($b[0].paths[.key] // 0))] | length')
  [ "$h" = 0 ] || err "pre-follow chapter $n was fetched (backlog download)"
done

unsigned=$(jq '[.[] | select(.sigOk != true)] | length' <<<"$HOOKS")
total=$(jq 'length' <<<"$HOOKS")
[ "$unsigned" = 0 ] && (( total > 0 )) && pass "webhooks: $total deliveries, all signed + verified" || err "webhooks: $unsigned of $total not verifiably signed"
# the minimum counts SCHEDULED sweeps only: the first digest after each
# restart is that boot's startup check (asserted per restart below)
RTISO=$(for rt in "${RESTARTS[@]}"; do date -u -d "@$rt" +%FT%TZ; done | jq -R . | jq -sc .)
read -r ndig nsched < <(jq -r --argjson rts "$RTISO" '[.[] | select(.event == "favorites.digest")] as $d
  | [$rts[] as $r | first($d[] | select(.t > $r)) | .t] as $s
  | "\($d | length) \([$d[] | select(.t as $t | $s | any(. == $t) | not)] | length)"' <<<"$HOOKS")
mindig=$(( D / (I + 30) - 1 ))
(( nsched >= mindig )) && pass "favorites.digest: $nsched scheduled sweeps (≥ $mindig) + $(( ndig - nsched )) startup checks" \
  || err "favorites.digest: $nsched scheduled sweeps < $mindig (+ $(( ndig - nsched )) startup checks, not counted)"
bad=$(jq '[.[] | select(.event == "favorites.digest" and (.body.data.checkFailures > 0 or .body.data.favoritesChecked != 1))] | length' <<<"$HOOKS")
[ "$bad" = 0 ] || err "$bad digests with check failures / not exactly one favorite checked"
for rt in "${RESTARTS[@]}"; do
  rtiso=$(date -u -d "@$rt" +%FT%TZ)
  first=$(jq -c --arg r "$rtiso" '[.[] | select(.event == "favorites.digest" and .t > $r)][0] // empty' <<<"$HOOKS")
  [ -n "$first" ] || { err "no digest after the restart at $rtiso"; continue; }
  lag=$(( $(date -d "$(jq -r .t <<<"$first")" +%s) - rt ))
  newc=$(jq '.body.data.newChaptersFound' <<<"$first")
  [ "$newc" = 0 ] && (( lag <= 150 )) && pass "restart $rtiso: startup check ran after ${lag}s, 0 new (no re-download)" \
    || err "restart $rtiso: first digest after ${lag}s with newChaptersFound=$newc"
done

nerr=$(grep -cE '"level":"(error|fatal)"|^fmd: (error|fatal)|FATAL' "$OUT/app.log")
[ "$nerr" = 0 ] && pass "app log: 0 error/fatal lines" || { err "app log: $nerr error/fatal lines"; grep -E '"level":"(error|fatal)"|^fmd: (error|fatal)|FATAL' "$OUT/app.log" | head -20; }

first_digest=$(jq -r '[.[] | select(.event == "favorites.digest")][0].t // empty' <<<"$HOOKS")
if [ -n "$first_digest" ] && [ -s "$OUT/mem.txt" ]; then
  fd=$(date -d "$first_digest" +%s)
  base=$(awk -v t="$fd" '$1 >= t && $2 > 0 { print $2; exit }' "$OUT/mem.txt")
  end=$(awk '$2 > 0 { v = $2 } END { print v }' "$OUT/mem.txt")
  peak=$(awk '$2 > m { m = $2 } END { print m }' "$OUT/mem.txt")
  echo "memory (MiB): after first sweep $base, end $end, peak $peak ($(wc -l < "$OUT/mem.txt") samples)"
  awk -v b="$base" -v e="$end" 'BEGIN { exit !(b > 0 && e < 1.5 * b) }' && pass "memory: end < 1.5× first-sweep" || err "memory: end $end MiB ≥ 1.5× $base MiB"
else
  err "memory: no samples / no digest"
fi

{
  echo "### Soak: ${MINUTES} min, interval ${INTERVAL} min"
  echo "published: ${PUBLISHED[*]:-none} · restarts: ${#RESTARTS[@]} · jobs: $njobs · library files: $nfiles · webhooks: $total (unsigned: $unsigned) · digests: $ndig"
  echo "memory MiB: after first sweep ${base:-?} → end ${end:-?} (peak ${peak:-?})"
  echo "result: $([ $FAIL = 0 ] && echo PASS || echo FAIL)"
} | tee "$OUT/summary.md"
exit $FAIL
