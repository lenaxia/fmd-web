---
type: fixed
---
**The "preferred site" star is a full-size target on every site-picker
row (story 76, `tsk-tidal-sunrise-plumbs`).** On a 390 px phone, a row
whose catalog is not installed fitted its name and the Install button
on one line and pushed the star onto a line of its own, where it was a
44 × 16 px target (axe `target-size`, serious, in both themes; seen on
real sites such as ARESManga and Azora Manga). The Install button and
the star now wrap together, and the star is always at least 44 px
tall, at 390, 360 and 1280 px. The same rows in the first-run site
list get the fix too; the search site filter and the Transfer site
picker have no star and were already fine. The mobile/a11y tests now
include catalog-required rows with long names, in a short and in a
virtualized (over 100 sites) list, scroll each star on screen, measure
it and run axe with it in view; the touch-target audit covers the
picker with those rows. Found by the v1.0.0-rc1 pre-tag audit (GAP 1).
