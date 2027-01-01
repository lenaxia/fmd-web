---
type: fixed
---
**A dialog's buttons stay below its scrolling content however the dialog
is written (post-1.0 follow-up from the v1.0.0-rc3 audit).** A dialog
found its button row only when the row was written directly inside it;
a button row inside a fragment or a conditional ended up scrolling with
the content instead of staying pinned below it. Fragments are now looked
through, and a button row that still lands in the scrolling content is
reported during development. In Import list, a long file name that is cut
short now shows in full as a tooltip.
