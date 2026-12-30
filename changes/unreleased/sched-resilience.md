---
type: fixed
---
**Favorites scheduler resilience (story 68, `tsk-shaded-vocalist-mines`)** —
If the database failed while the favorites scheduler was reading the
favorites list, scheduled checks stopped until a restart, without any
message: the same silent stall as the early-timer bug fixed in 0.7.0,
reached another way. Now a failed read is retried every 60 s and logged
once for the whole outage, with one more line when reads work again. The
check at startup and a changed check interval are retried the same way.
A new warning appears when favorites exist but no scheduled check has
started for 3 × the check interval, and `GET /api/metrics` shows the
same state (`fmd_favorites_scheduler_stalled`,
`fmd_favorites_scheduler_last_check_timestamp_seconds`,
`fmd_favorites_scheduler_list_failures`). The same review fixed three
smaller cases of an error stopping a background loop: a webhook waiting
for the proxy is no longer lost when the settings read fails, the
download queue no longer stays stuck waiting for the module registry
when its readiness check or its log line fails, and a download worker
no longer stops when writing its log line fails.
