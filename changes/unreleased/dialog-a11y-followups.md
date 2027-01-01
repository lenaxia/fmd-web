---
type: fixed
---
**Import list and the command palette pass the 1.0 accessibility bar
(story 81, `tsk-spurious-wardrobe-picnics`, follow-ups from the #72
review).** In Import list, the report that lists a loaded file's entries
is now a labelled scroll region ("Import report") that you can reach with
Tab and scroll with the arrow keys. axe used to flag it as a serious
`scrollable-region-focusable` violation at every size, in both themes.
The palette's Close button no longer covers the right end of the search
box on phones or desktops. A very long file name in Import list now
truncates instead of making the dialog scroll sideways.
