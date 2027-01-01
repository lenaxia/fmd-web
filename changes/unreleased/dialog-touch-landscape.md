---
type: fixed
---
**Dialog buttons are full-size touch targets on a landscape phone, and
the Close (X) no longer covers a dialog's title (story 82,
`tsk-vibrant-sweater-restricts`, v1.0.0-rc2 accessibility findings NEW-2
and NEW-3).** A phone held sideways (for example 844 × 390) got desktop
sizes inside dialogs: in Transfer site, "Check mapping" and the target
site rows were 32 px tall, the search box 40 px and "Choose file" in
Import list 36 px. On any touch screen, every control in a dialog is
now at least 44 × 44 px, and the label around the "Clear downloaded
chapter list" checkbox is a 44 px target. Desktops with a mouse keep
their compact sizes. At 320, 360 and 390 px wide (and on desktops), a
long dialog title ran under the X. The title and description now wrap
clear of it.
