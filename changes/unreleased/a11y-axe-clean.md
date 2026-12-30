---
type: fixed
---
**No axe violations on empty pickers and toggle lists (story 71,
`tsk-robust-engine-tasks`).** When the Transfer site picker had no
matching site, its "No site matches …" text sat inside the list that
screen readers treat as a listbox. axe flags that as
`aria-required-children` (critical). The empty message for every
search list, the command palette included, now renders after the list
in a polite live region, so screen readers also announce it. The
webhook event switches, the "Remove the stored secret" checkbox (in
Settings and in the first-run Notify step), the two Output renaming
toggles and the Import-from-FMD2 opt-ins are now 24 px targets and no
longer shrink on narrow phones. Before, they were 16 px (13 px for the
import opt-ins) on a 24 px pitch. That passed the WCAG 2.5.8 spacing
exception by exactly 0 px, so any sub-pixel layout change made it an
axe `target-size` violation (serious). On phones the import opt-ins and
the secret checkbox also get the 44 px touch row. Also fixed: the dialog
and sheet close button (×) was a 16 px target on desktop; it is now a
24 px button, with the icon still 16 px in the same place. The site
Configure option checkboxes and the site proxy override no longer
shrink to 13 px next to a long label on phones. An Inbox series title
no longer reaches under its "Download all" button. The mobile/a11y axe
run now includes WCAG 2.2 target-size, which axe leaves off by default. New mobile/a11y
fixtures check every case at 390, 360 and 1280 px in both themes. They
also check that any toggle smaller than 24 px anywhere in Settings
clears the spacing exception by at least 2 px. These were found by the
PR #39/#40 reviews and the 1.0 readiness audit (GAP-B).
