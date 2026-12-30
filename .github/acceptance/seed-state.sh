#!/usr/bin/env bash
# seed-state.sh — puts user state into a fresh fmd-web instance (acceptance
# jobs `upgrade` and `backup-restore`): one value in every user-saved
# settings section, the webhook with a signing secret, a favorite, one
# finished download from the offline mock site, and (SEED_PROXY=1) a global
# proxy with a password last, so the download is not routed through it.
#
# Usage: BASE=http://localhost:3000 MOCK_BASE=http://e2e-mock.test:8081 \
#          HOOK_URL=http://hook:8099/hook HOOK_SECRET=… [SEED_PROXY=1] seed-state.sh
# Works against every published image since v0.6.0 (only API shapes that
# release already had). From the dry run's seed-state.sh (story 32).
set -euo pipefail
. "$(dirname "$0")/lib.sh"
: "${MOCK_BASE:?}" "${HOOK_URL:?}" "${HOOK_SECRET:?}"

wait_ready
TOKEN=$(api_token)
export TOKEN
log "seeding settings"
api -X PUT "$BASE/api/settings/favorites" -d '{"intervalMinutes":37,"checkAtStartup":false}' >/dev/null
api -X PUT "$BASE/api/settings/output" -d '{"format":"zip","chapterNameTemplate":"%CHAPTER%","digitPadding":3}' >/dev/null
api -X PUT "$BASE/api/settings/retention" -d '{"days":12}' >/dev/null
api -X PUT "$BASE/api/settings/webhook" -d "$(jq -n --arg url "$HOOK_URL" --arg secret "$HOOK_SECRET" \
  '{url:$url,secret:$secret,events:{chapterDownloaded:true,favoritesDigest:true,failureDigest:true,chapterNew:true,jobFailed:true}}')" >/dev/null

MOD=$(api "$BASE/api/modules" | jq -er '.modules[0].id')
MANGA="$MOCK_BASE/manga/alpha-quest"
log "follow + one download (module $MOD)"
api -X POST "$BASE/api/favorites" -d "$(jq -n --arg m "$MOD" --arg u "$MANGA" '{moduleId:$m,url:$u,title:"Alpha Quest",autoDownload:true}')" >/dev/null
JOB=$(api -X POST "$BASE/api/jobs/download" -d "$(jq -n --arg m "$MOD" --arg u "$MANGA" \
  '{moduleId:$m,mangaUrl:$u,mangaTitle:"Alpha Quest",chapterLink:"/manga/alpha-quest/ch/1",chapterName:"Chapter 1: The Beginning"}')" | jq -er .job.id)
state=$(wait_job "$JOB" 120)
[ "$state" = "done" ] || { echo "::error::seed download job $JOB ended $state"; api "$BASE/api/jobs/$JOB" >&2; exit 1; }

test=$(api -X POST "$BASE/api/settings/webhook/test" -d "{}")
jq -e '.delivered == true' <<<"$test" >/dev/null || { echo "::error::webhook test not delivered: $test"; exit 1; }

if [ "${SEED_PROXY:-0}" = 1 ]; then
  log "global proxy with a password (last: nothing is fetched through it here)"
  api -X PUT "$BASE/api/settings/proxy" -d '{"type":"HTTP","host":"proxy.invalid","port":"3128","user":"u","pass":"proxy-pass"}' >/dev/null
fi
log "seeded: settings, webhook+secret, favorite, job $JOB done$([ "${SEED_PROXY:-0}" = 1 ] && echo ', proxy+password')"
