"use client"

import * as React from "react"
import { cn } from "cn"
import { HoverCard as HoverCardPrimitive } from "radix-ui"

/**
 * Vendored shadcn/ui HoverCard, plus one guard against a timer leak in
 * Radix's HoverCard (@radix-ui/react-hover-card 1.2.x).
 *
 * Radix opens the card from TWO trigger events, pointerenter and focus,
 * and each one starts a fresh open timer without clearing the one
 * already pending (`handleOpen` overwrites `openTimerRef`). A click on
 * a hovered row fires both, so the first timer is orphaned: neither a
 * pointerleave/blur (`handleClose` clears only the latest timer) nor
 * the unmount cleanup can cancel it. It then fires anyway:
 *   - in the browser, the card pops open after the pointer has left;
 *   - in jsdom, it can fire after the test environment is torn down and
 *     throw `ReferenceError: window is not defined` (the CI flake in
 *     web/test/all-sites-search.test.tsx).
 *
 * The trigger therefore forwards ONE open request per approach: while an
 * open request is outstanding (the card has not opened or closed since),
 * a second pointerenter/focus is swallowed (`preventDefault` makes
 * Radix's composed handler skip it). A pointerleave, a blur, or the card
 * opening or closing ends the request, so the next approach opens again.
 */
const OpenStateContext = React.createContext<boolean | undefined>(undefined)

function HoverCard({
  open: openProp,
  onOpenChange,
  defaultOpen,
  ...props
}: React.ComponentProps<typeof HoverCardPrimitive.Root>) {
  const [mirrored, setMirrored] = React.useState<boolean>(defaultOpen ?? false)
  const handleOpenChange = React.useCallback(
    (next: boolean): void => {
      setMirrored(next)
      onOpenChange?.(next)
    },
    [onOpenChange]
  )
  return (
    <OpenStateContext.Provider value={openProp ?? mirrored}>
      <HoverCardPrimitive.Root
        data-slot="hover-card"
        {...(openProp !== undefined ? { open: openProp } : {})}
        {...(defaultOpen !== undefined ? { defaultOpen } : {})}
        onOpenChange={handleOpenChange}
        {...props}
      />
    </OpenStateContext.Provider>
  )
}

function HoverCardTrigger({
  onPointerEnter,
  onPointerLeave,
  onFocus,
  onBlur,
  ...props
}: React.ComponentProps<typeof HoverCardPrimitive.Trigger>) {
  const open = React.useContext(OpenStateContext)
  // An open request Radix is still timing (see the header comment).
  const pending = React.useRef(false)
  React.useEffect((): void => {
    pending.current = false // the card opened or closed: the request is spent
  }, [open])
  const requestOpen = (event: React.SyntheticEvent): void => {
    if (event.defaultPrevented) {
      return
    }
    if (pending.current) {
      event.preventDefault() // Radix would orphan its pending open timer
      return
    }
    pending.current = true
  }
  return (
    <HoverCardPrimitive.Trigger
      data-slot="hover-card-trigger"
      onPointerEnter={(event): void => {
        onPointerEnter?.(event)
        if (event.pointerType !== "touch") {
          requestOpen(event)
        }
      }}
      onPointerLeave={(event): void => {
        onPointerLeave?.(event)
        if (event.pointerType !== "touch") {
          pending.current = false
        }
      }}
      onFocus={(event): void => {
        onFocus?.(event)
        requestOpen(event)
      }}
      onBlur={(event): void => {
        onBlur?.(event)
        pending.current = false
      }}
      {...props}
    />
  )
}

function HoverCardContent({
  className,
  align = "start",
  sideOffset = 4,
  ...props
}: React.ComponentProps<typeof HoverCardPrimitive.Content>) {
  return (
    <HoverCardPrimitive.Portal data-slot="hover-card-portal">
      <HoverCardPrimitive.Content
        data-slot="hover-card-content"
        align={align}
        sideOffset={sideOffset}
        className={cn(
          "z-50 w-80 origin-(--radix-hover-card-content-transform-origin) rounded-md border bg-popover p-4 text-popover-foreground shadow-md outline-hidden data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95 data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95",
          className
        )}
        {...props}
      />
    </HoverCardPrimitive.Portal>
  )
}

export { HoverCard, HoverCardTrigger, HoverCardContent }
