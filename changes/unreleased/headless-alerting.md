---
type: added
---
**Webhook alerts for a stopped scheduler; check-failure alerts survive a
restart (story 72, `tsk-savvy-spiral-restricts`)** — A webhook-only
operator now hears when scheduled favorites checks stop. Two new event
classes, `health.degraded` and `health.recovered`, are sent once each per
episode: `cause: "db_unavailable"` when 3 scheduler passes in a row
(about 2 minutes) could not read the favorites from the database,
including a database that fails from boot, and `cause:
"scheduler_stalled"` when favorites are scheduled but no scheduled check
has started for 3 × the interval (the 0.7.x stall warning). Nothing more
is sent while an episode lasts, and an episode open at a restart is not
announced twice. The new `health` toggle (Settings → Webhook, "Scheduled
checks stopped or recovered") is on by default. A `failure.digest`
window that is still open at shutdown is now kept in `app.db` like
`job.failed`'s and delivered after the restart, at most once, instead of
being dropped (0.7.0 known issue).
