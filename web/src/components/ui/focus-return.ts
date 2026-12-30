import * as React from "react"

/**
 * VENDORED PATCH (WCAG 2.4.3, story 55): where focus goes back to when a
 * Radix dialog or sheet closes. Radix returns it to its own Trigger, and
 * our overlays are opened by state (a palette shortcut, a menu item), so
 * focus fell to <body>. The element focused when the overlay opened is
 * the target; a menu item stands for its menu's trigger (the item is
 * gone once the menu closes).
 */
function focusReturnTarget(active: Element | null): HTMLElement | null {
  if (!(active instanceof HTMLElement) || active === document.body) {
    return null
  }
  const menu = active.closest('[role="menu"]')
  if (menu !== null) {
    const triggerId = menu.getAttribute("aria-labelledby")
    const trigger = triggerId !== null ? document.getElementById(triggerId) : null
    return trigger instanceof HTMLElement ? trigger : null
  }
  return active
}

/** The open/close auto-focus handlers for a Radix overlay's Content. */
export function useFocusReturn(handlers: {
  readonly onOpenAutoFocus?: ((event: Event) => void) | undefined
  readonly onCloseAutoFocus?: ((event: Event) => void) | undefined
}): { onOpenAutoFocus: (event: Event) => void; onCloseAutoFocus: (event: Event) => void } {
  const returnFocus = React.useRef<HTMLElement | null>(null)
  return {
    onOpenAutoFocus: (event) => {
      returnFocus.current = focusReturnTarget(document.activeElement)
      handlers.onOpenAutoFocus?.(event)
    },
    onCloseAutoFocus: (event) => {
      handlers.onCloseAutoFocus?.(event)
      const target = returnFocus.current
      returnFocus.current = null
      if (event.defaultPrevented || target === null || !target.isConnected) {
        return
      }
      // Only when nothing else took focus meanwhile (a page the
      // overlay's action opened may focus its own field).
      const active = document.activeElement
      const container = event.target instanceof Node ? event.target : null
      if (active !== null && active !== document.body && !(container?.contains(active) ?? false)) {
        return
      }
      event.preventDefault()
      target.focus()
    },
  }
}
