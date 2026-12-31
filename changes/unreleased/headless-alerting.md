---
type: added
---
**Webhook alerts for a stopped scheduler; check-failure alerts survive a
restart (story 72, `tsk-savvy-spiral-restricts`)** — A webhook-only
operator now hears when scheduled favorites checks stop. Two new event
classes, `health.degraded` and `health.recovered`, are sent once each per
episode: `cause: "db_unavailable"` when 3 scheduler passes in a row
(about 2 minutes) could not read the favorites from the database,
including reads that fail from the first pass after boot (if `app.db`
cannot be opened at all, the process exits at boot and sends no
webhook), and `cause:
"scheduler_stalled"` when favorites are scheduled but no scheduled check
has started for 3 × the interval (the 0.7.x stall warning). Nothing more
is sent while an episode lasts. An open episode is kept in the data-dir
file `health-episodes.json` (not in `app.db`, which may be what failed),
so a restart inside it is not announced twice and the restart after a
repair still sends the one `health.recovered`. The new `health` toggle (Settings → Webhook, "Scheduled
checks stopped or recovered") is on by default. A `failure.digest`
window that is still open at shutdown is now kept in `app.db` like
`job.failed`'s and delivered after the restart, at most once, instead of
being dropped (0.7.0 known issue).
