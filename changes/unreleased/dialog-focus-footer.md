---
type: fixed
---
**A focused control is never hidden under a dialog's buttons (story 80,
`tsk-usable-tabby-prosper`, v1.0.0-rc2 accessibility findings NEW-1(a)
and NEW-1(b), a side effect of the story 78 dialog fix).** Since rc2 a
long dialog's buttons were pinned over content that scrolled underneath
them. In the Transfer site dialog, pressing Tab to "Clear downloaded
chapter list" left the checkbox completely under the buttons at
320 × 640, at 360 × 740 after a mapping preview, and on a desktop at
200 % zoom (WCAG 2.2 AA 2.4.11, Focus Not Obscured). At 320 × 640 the
buttons also covered "Check mapping" once a target site was picked (axe
target-size, serious). Now only the dialog's content scrolls, and the
buttons sit below it, so nothing can rest under them. A control reached
with Tab, including when focus wraps from the last control back to the
first, scrolls into view inside the content. The Close button stays in
its corner instead of scrolling away. Import list, Change save-to and
every other dialog get the same fix, and a long file name in Import
list no longer pushes "Choose list file" past the screen edge. The
story 78 guarantees still hold: the dialog fits the screen, its buttons
stay on screen, and on touch they are at least 44 px. Dialogs look the
same as before when their content fits.
