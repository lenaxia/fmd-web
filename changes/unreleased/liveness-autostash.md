---
type: fixed
---
**Site-liveness state commit survives a dirty checkout during a push race (story 85, `tsk-valiant-lobster-picnics`)** — when `main` moved during the weekly run and the runner checkout had a modified tracked file, the retry's `git rebase` refused the dirty tree and the "Commit liveness state" step failed with exit 128. It now rebases with `--autostash`, and any rebase that cannot run falls back to re-committing this run's state files on the new tip. The release notes now also say that a green site-liveness run means the check ran, not that every site works, and where per-site health is recorded: read each site's `lastOutcome` in `liveness.json`, because a skipped site keeps `status: ok`.
