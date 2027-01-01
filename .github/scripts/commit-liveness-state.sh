#!/usr/bin/env bash
# Commit the site-liveness state files and push them to the target
# branch (site-liveness.yml, "Commit liveness state"; story 83).
#
#   commit-liveness-state.sh <file>...
#
# - Files that do not exist are skipped (a run that died before its first
#   checkpoint has nothing to commit); nothing changed = exit 0.
# - The commit message carries [skip ci]. A GITHUB_TOKEN push starts no
#   workflow anyway; the marker keeps it that way if the token changes.
# - A rejected push (typically non-fast-forward: something merged to main
#   during the ~1 h run) is retried up to LIVENESS_PUSH_ATTEMPTS times:
#   fetch, rebase the one state commit onto the new tip, push again. If the
#   rebase conflicts (only another liveness run writes these files, and the
#   workflow's concurrency group serializes those), this run's files win:
#   the commit is re-made on the fresh tip from the saved copies.
# - The rebase runs with --autostash: a tracked file the run left dirty
#   (nothing known does, but a plain rebase refuses a dirty tree and the
#   step died with exit 128) is stashed around the rebase and restored.
#   Any rebase that fails, for whatever reason, takes the fallback above;
#   its hard reset drops such a stray edit (the runner is thrown away).
#
# Env: LIVENESS_REMOTE (origin), LIVENESS_BRANCH (main),
#      LIVENESS_PUSH_ATTEMPTS (5), LIVENESS_RETRY_SLEEP (seconds, base of a
#      linear backoff; 5), LIVENESS_COMMIT_MESSAGE.
set -euo pipefail

remote="${LIVENESS_REMOTE:-origin}"
branch="${LIVENESS_BRANCH:-main}"
attempts="${LIVENESS_PUSH_ATTEMPTS:-5}"
retry_sleep="${LIVENESS_RETRY_SLEEP:-5}"
message="${LIVENESS_COMMIT_MESSAGE:-site-liveness weekly run [sitecheck] [skip ci]}"

if [ "$#" -eq 0 ]; then
  echo "usage: $0 <file>..." >&2
  exit 2
fi

files=()
for f in "$@"; do
  if [ -e "$f" ]; then
    files+=("$f")
  else
    echo "skip: $f does not exist"
  fi
done
if [ "${#files[@]}" -eq 0 ]; then
  echo "no liveness files to commit"
  exit 0
fi

git add -- "${files[@]}"
if git diff --cached --quiet -- "${files[@]}"; then
  echo "no liveness changes to commit"
  exit 0
fi
git commit --quiet -m "$message" -- "${files[@]}"

# This run's output, kept for the conflict fallback below.
snapshot="$(mktemp -d)"
trap 'rm -rf "$snapshot"' EXIT
for f in "${files[@]}"; do
  mkdir -p "$snapshot/$(dirname "$f")"
  cp -p -- "$f" "$snapshot/$f"
done

for ((i = 1; i <= attempts; i++)); do
  if git push "$remote" "HEAD:refs/heads/$branch"; then
    echo "pushed liveness state to $remote/$branch (attempt $i)"
    exit 0
  fi
  if [ "$i" -eq "$attempts" ]; then
    break
  fi
  echo "push rejected (attempt $i of $attempts): fetching $remote/$branch and rebasing"
  sleep $((retry_sleep * i))
  git fetch --quiet "$remote" "$branch"
  if ! git rebase --quiet --autostash FETCH_HEAD; then
    # No rebase is in progress when it failed before starting.
    git rebase --abort 2>/dev/null || true
    echo "rebase conflicted or could not run: re-committing this run's copies on $remote/$branch"
    git reset --quiet --hard FETCH_HEAD
    for f in "${files[@]}"; do
      mkdir -p "$(dirname "$f")"
      cp -p -- "$snapshot/$f" "$f"
    done
    git add -- "${files[@]}"
    if git diff --cached --quiet -- "${files[@]}"; then
      echo "$remote/$branch already has this run's state"
      exit 0
    fi
    git commit --quiet -m "$message" -- "${files[@]}"
  fi
done

echo "::error::could not push liveness state to $remote/$branch after $attempts attempts" >&2
exit 1
