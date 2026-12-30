---
type: fixed
---
**Scheduler watchdog and interval fixes (story 75,
`tsk-worldly-sturgeon-leaves`).** If the database is down from the
moment the app starts, the favorites scheduler is now reported as
stalled after 3 × the default check interval, in the log and as
`fmd_favorites_scheduler_stalled` on `GET /api/metrics`. Before, it
only learned the interval from a listing that worked, so it never
counted as stalled. When checks start again, the "scheduled checks are
running again" line is logged by the pass that runs them. Before, it
could come up to 15 min late. An `FMD_FAVORITE_INTERVAL_MS` below one
minute is now clamped to 1 min, with a warning at startup. Before, a
value under 30 s rounded to 0 minutes, which silently turned scheduled
checks off. If the download lane's registry readiness check throws, it
is logged once per run of failures instead of not at all.
When an upgrade keeps a saved MangaKatana Server setting other than
Server 2, the startup log now says to switch it to Server 2 by hand if
downloads fail.
