---
type: fixed
---
**The acceptance soak counts scheduled favorites checks only (story 75,
`tsk-worldly-sturgeon-leaves`).** The soak's minimum number of
`favorites.digest` webhooks used to count the startup check after each
restart too, so two restarts let a run with too few scheduled checks
pass. The minimum now counts scheduled checks only. The startup check
after each restart is still asserted on its own.
