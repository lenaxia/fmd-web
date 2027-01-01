#!/usr/bin/env bash
# Dry run of commit-liveness-state.sh against scratch repos (story 83):
# a bare "origin", a shallow single-branch clone standing in for the
# actions/checkout runner, and a second clone that pushes concurrently.
# No network, nothing outside a temp dir.
#
#   bash .github/scripts/commit-liveness-state.test.sh
set -euo pipefail

script="$(cd "$(dirname "$0")" && pwd)/commit-liveness-state.sh"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
export GIT_CONFIG_GLOBAL="$work/gitconfig" GIT_CONFIG_NOSYSTEM=1
git config --global user.name test
git config --global user.email test@example.invalid
git config --global init.defaultBranch main
git config --global advice.detachedHead false
export LIVENESS_RETRY_SLEEP=0

state=server/tools/sitecheck/liveness.json
report=server/tools/sitecheck/liveness.report.json
fails=0
pass() { echo "PASS: $1"; }
fail() { echo "FAIL: $1"; fails=$((fails + 1)); }

# A fresh origin with one commit, a runner checkout of it (shallow, like
# actions/checkout fetch-depth 1) and a peer clone.
setup() {
  rm -rf "$work/origin.git" "$work/seed" "$work/runner" "$work/peer"
  git init --quiet --bare "$work/origin.git"
  git init --quiet "$work/seed"
  mkdir -p "$work/seed/server/tools/sitecheck"
  echo 'export {}' > "$work/seed/server/tools/sitecheck/run.ts"
  git -C "$work/seed" add -A
  git -C "$work/seed" commit --quiet -m init
  git -C "$work/seed" push --quiet "$work/origin.git" HEAD:refs/heads/main
  git clone --quiet --depth 1 --branch main "file://$work/origin.git" "$work/runner"
  git clone --quiet "file://$work/origin.git" "$work/peer"
}

peer_push() { # <path> <content> <message>
  mkdir -p "$work/peer/$(dirname "$1")"
  echo "$2" > "$work/peer/$1"
  git -C "$work/peer" add -A
  git -C "$work/peer" commit --quiet -m "$3"
  git -C "$work/peer" push --quiet origin HEAD:main
}

write_state() { # <content>
  mkdir -p "$work/runner/server/tools/sitecheck"
  echo "{\"week\":\"$1\"}" > "$work/runner/$state"
  echo "{\"run\":\"$1\"}" > "$work/runner/$report"
}

run() { (cd "$work/runner" && bash "$script" "$state" "$report") > "$work/out" 2>&1; }
origin_log() { git -C "$work/origin.git" log --format=%s main; }
origin_show() { git -C "$work/origin.git" show "main:$1"; }

# 1. No state files at all (a run that died before its first checkpoint).
setup
before="$(git -C "$work/origin.git" rev-parse main)"
if run && [ "$(git -C "$work/origin.git" rev-parse main)" = "$before" ] && grep -q 'no liveness files' "$work/out"; then
  pass "no files: exit 0, nothing pushed"
else fail "no files"; cat "$work/out"; fi

# 2. State files already on main and unchanged.
setup
peer_push "$state" '{"week":"w1"}' 'state w1'
peer_push "$report" '{"run":"w1"}' 'report w1'
git -C "$work/runner" pull --quiet --ff-only
write_state w1
before="$(git -C "$work/origin.git" rev-parse main)"
if run && [ "$(git -C "$work/origin.git" rev-parse main)" = "$before" ] && grep -q 'no liveness changes' "$work/out"; then
  pass "no change: exit 0, nothing pushed"
else fail "no change"; cat "$work/out"; fi

# 3. Plain push, nobody else pushed.
setup
write_state w2
if run && [ "$(origin_show "$state")" = '{"week":"w2"}' ] && [ "$(origin_log | head -1)" = 'site-liveness weekly run [sitecheck] [skip ci]' ]; then
  pass "plain push: state on main, message has [skip ci]"
else fail "plain push"; cat "$work/out"; fi

# 4. Concurrent push: something merged to main during the run.
setup
peer_push web/app.ts 'merged during the run' 'unrelated merge'
write_state w3
if run && grep -q 'attempt 2' "$work/out" \
  && [ "$(origin_log | head -2 | tr '\n' '|')" = 'site-liveness weekly run [sitecheck] [skip ci]|unrelated merge|' ] \
  && [ "$(origin_show web/app.ts)" = 'merged during the run' ] && [ "$(origin_show "$state")" = '{"week":"w3"}' ] \
  && [ "$(git -C "$work/origin.git" rev-list --min-parents=2 --count main)" = 0 ]; then
  pass "concurrent push: rebased onto the merge, linear history, both changes kept"
else fail "concurrent push"; cat "$work/out"; origin_log; fi

# 5. Main moves again right before each of the first 3 pushes: a git
#    shim lands a peer commit on origin, then runs the real push, which
#    is rejected non-fast-forward for real.
setup
real_git="$(command -v git)"
mkdir -p "$work/shim"
cat > "$work/shim/git" <<SHIM
#!/usr/bin/env bash
if [ "\$1" = push ]; then
  n=\$(cat "$work/races" 2>/dev/null || echo 0)
  if [ "\$n" -lt 3 ]; then
    echo \$((n + 1)) > "$work/races"
    (cd "$work/peer" && "$real_git" pull --quiet --rebase origin main \\
      && echo "race \$n" > "race-\$n.txt" && "$real_git" add -A \\
      && "$real_git" commit --quiet -m "race \$n" && "$real_git" push --quiet origin HEAD:main)
  fi
fi
exec "$real_git" "\$@"
SHIM
chmod +x "$work/shim/git"
rm -f "$work/races"
write_state w4
if PATH="$work/shim:$PATH" run && [ "$(grep -c 'push rejected' "$work/out")" = 3 ] && grep -q 'attempt 4' "$work/out" \
  && [ "$(origin_log | head -4 | tr '\n' '|')" = 'site-liveness weekly run [sitecheck] [skip ci]|race 2|race 1|race 0|' ]; then
  pass "three consecutive races: rejected 3 times, pushed on attempt 4 on top of all three"
else fail "three races"; cat "$work/out"; origin_log; fi

# 6. Bounded: main keeps moving past every attempt -> red, no loop.
setup
cat > "$work/origin.git/hooks/pre-receive" <<'HOOK'
#!/usr/bin/env bash
while read -r _ _ _; do :; done
echo "rejected" >&2
exit 1
HOOK
chmod +x "$work/origin.git/hooks/pre-receive"
write_state w5
if ! run && grep -q 'after 5 attempts' "$work/out" && [ "$(grep -c 'push rejected' "$work/out")" = 4 ]; then
  pass "always rejected: exit 1 after 5 attempts"
else fail "bounded retries"; cat "$work/out"; fi

# 7. Conflict: main's state file changed during the run -> this run's copy wins.
setup
peer_push "$state" '{"week":"w0"}' 'state w0'
write_state w6
if run && grep -q 'rebase conflicted' "$work/out" && [ "$(origin_show "$state")" = '{"week":"w6"}' ] \
  && [ "$(origin_log | head -2 | tr '\n' '|')" = 'site-liveness weekly run [sitecheck] [skip ci]|state w0|' ] \
  && [ -z "$(git -C "$work/runner" status --porcelain)" ]; then
  pass "conflicting state on main: re-committed this run's files on the new tip"
else fail "conflict fallback"; cat "$work/out"; origin_log; fi

# 8. Only the state file exists (no report yet).
setup
mkdir -p "$work/runner/server/tools/sitecheck"
echo '{"week":"w7"}' > "$work/runner/$state"
if run && grep -q "skip: $report" "$work/out" && [ "$(origin_show "$state")" = '{"week":"w7"}' ]; then
  pass "missing report: state file still committed"
else fail "partial files"; cat "$work/out"; fi

# 9. Unrelated dirty files in the checkout are never committed.
setup
echo junk > "$work/runner/stray.txt"
write_state w8
if run && ! git -C "$work/origin.git" cat-file -e main:stray.txt 2>/dev/null; then
  pass "unrelated files are not committed"
else fail "unrelated files"; cat "$work/out"; fi

# 10. A tracked file left dirty by the run plus a concurrent push: a plain
#     rebase refuses the dirty tree ("cannot rebase: You have unstaged
#     changes") and the old `git rebase --abort` died with exit 128
#     (pr-75.review.md). --autostash rebases around it and restores it.
setup
peer_push web/app.ts 'merged during the run' 'unrelated merge'
echo 'dirtied by the run' >> "$work/runner/server/tools/sitecheck/run.ts"
write_state w9
if run && grep -q 'attempt 2' "$work/out" && ! grep -q 'rebase conflicted' "$work/out" \
  && [ "$(origin_log | head -2 | tr '\n' '|')" = 'site-liveness weekly run [sitecheck] [skip ci]|unrelated merge|' ] \
  && [ "$(origin_show "$state")" = '{"week":"w9"}' ] && [ "$(origin_show web/app.ts)" = 'merged during the run' ] \
  && [ "$(origin_show server/tools/sitecheck/run.ts)" = 'export {}' ] \
  && [ "$(git -C "$work/runner" status --porcelain)" = ' M server/tools/sitecheck/run.ts' ] \
  && [ -z "$(git -C "$work/runner" stash list)" ]; then
  pass "dirty tracked file + concurrent push: autostashed, pushed on attempt 2, dirty edit kept local only"
else fail "dirty tree + push race"; cat "$work/out"; origin_log; fi

# 11. The same dirty file when the state file conflicts too: the fallback
#     still re-commits this run's copies (and drops the stray edit).
setup
peer_push "$state" '{"week":"w0"}' 'state w0'
echo 'dirtied by the run' >> "$work/runner/server/tools/sitecheck/run.ts"
write_state w10
if run && grep -q 'rebase conflicted' "$work/out" && [ "$(origin_show "$state")" = '{"week":"w10"}' ] \
  && [ "$(origin_log | head -2 | tr '\n' '|')" = 'site-liveness weekly run [sitecheck] [skip ci]|state w0|' ] \
  && [ "$(origin_show server/tools/sitecheck/run.ts)" = 'export {}' ]; then
  pass "dirty tracked file + conflicting state on main: fallback re-commits this run's files"
else fail "dirty tree + conflict"; cat "$work/out"; origin_log; fi

echo
if [ "$fails" -eq 0 ]; then echo "all scenarios passed"; else echo "$fails scenario(s) failed"; exit 1; fi
