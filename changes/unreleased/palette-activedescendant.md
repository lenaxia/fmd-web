---
type: fixed
---
**The command palette's result list no longer points screen readers at
an option that is gone (story 77, `tsk-torrid-elephant-refrains`).**
cmdk marks the active option on the search field and on the result
list (`aria-activedescendant`). An earlier fix (story 55) kept only the
field's reference in step with the list. When a query was typed key by
key, the list kept the id of an option the filter had just removed. axe
reported this as `aria-valid-attr-value` (critical) in both themes, at
390 and 1280 px. Both references now always name the option that is
selected, or are removed when nothing is selected. Arrow-key navigation
and what the focused search field announces are unchanged. A new
mobile/a11y test types the query one key at a time and then arrows
through the results, checking both references and axe (WCAG 2.2 AA)
after every step. The existing test filled the query in one step, so it
never reached this state. Found by the 1.0 mobile/a11y audit (MA-01).
