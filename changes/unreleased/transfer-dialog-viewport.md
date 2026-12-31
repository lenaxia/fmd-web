---
type: fixed
---
**Dialogs fit the phone screen, and their buttons can always be tapped
(story 78, `tsk-retro-harvest-types`, v1.0 mobile/a11y finding MA-03).**
On a phone held sideways (844 × 390), the Transfer site dialog was
taller than the screen and could not scroll, so Close, Cancel and
Transfer could not be reached. Upright phones hit the same problem once
the mapping preview appeared: Close and Cancel went off-screen at
390 × 844, and only 25 px of Transfer was left at 360 × 740. Every dialog
is now at most the screen's height and scrolls inside itself. Its
buttons stay pinned to the bottom edge, and on a touch screen they are
at least 44 px tall at every width, landscape included, as is the
Close button. The Import list dialog with a long list loaded, which went
off-screen at 320 × 568 and in landscape, and Change save-to, whose
buttons were 36 px tall in landscape, get the same fix. On phones the
Transfer, Import list and Change save-to dialogs also keep a 16 px
margin from the screen edges. New phone tests cover 320 × 568, 360 × 740,
390 × 844 and 844 × 390, including after a mapping preview. Desktop
layout is unchanged.
