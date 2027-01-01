import * as React from "react"
import { cn } from "cn"
import { XIcon } from "lucide-react"
import { Dialog as DialogPrimitive } from "radix-ui"

import { Button } from "@/components/ui/button"
import { useFocusReturn } from "@/components/ui/focus-return"

function Dialog({
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Root>) {
  return <DialogPrimitive.Root data-slot="dialog" {...props} />
}

function DialogTrigger({
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Trigger>) {
  return <DialogPrimitive.Trigger data-slot="dialog-trigger" {...props} />
}

function DialogPortal({
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Portal>) {
  return <DialogPrimitive.Portal data-slot="dialog-portal" {...props} />
}

function DialogClose({
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Close>) {
  return <DialogPrimitive.Close data-slot="dialog-close" {...props} />
}

function DialogOverlay({
  className,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Overlay>) {
  return (
    <DialogPrimitive.Overlay
      data-slot="dialog-overlay"
      className={cn(
        "fixed inset-0 z-50 bg-black/50 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:animate-in data-[state=open]:fade-in-0",
        className
      )}
      {...props}
    />
  )
}

function DialogContent({
  className,
  bodyClassName,
  children,
  showCloseButton = true,
  onOpenAutoFocus,
  onCloseAutoFocus,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Content> & {
  showCloseButton?: boolean
  /** Classes for the scrolling body region (everything but the footer). */
  bodyClassName?: string
}) {
  const focusReturn = useFocusReturn({ onOpenAutoFocus, onCloseAutoFocus })
  // VENDORED PATCH (MA-03 follow-up, story 80): the footer is lifted OUT
  // of the scroll container. The sticky footer of #66 sat over a scrolling
  // content box, so content (a focused checkbox, 'Check mapping') could
  // rest under it: WCAG 2.4.11 and axe target-size. Now every child but
  // DialogFooter goes into the body, the only scroller, and the footer is
  // a sibling below it. Nothing can scroll under the actions, and the
  // browser's focus scrolling keeps a focused control inside the body,
  // which ends where the footer starts.
  const parts = React.Children.toArray(children)
  const footer = parts.filter(isDialogFooter)
  const body = parts.filter((part) => !isDialogFooter(part))
  return (
    <DialogPortal data-slot="dialog-portal">
      <DialogOverlay />
      <DialogPrimitive.Content
        data-slot="dialog-content"
        // VENDORED PATCH (R3, MA-03): never taller than the viewport. A
        // long dialog scrolls inside its body while the footer stays on
        // screen, on a 390 px tall landscape phone and after content grows
        // (the Transfer preview). overflow-y-auto is only the fallback for
        // a viewport shorter than the footer itself.
        className={cn(
          "fixed top-[50%] left-[50%] z-50 flex max-h-[calc(100dvh-2rem)] w-full max-w-[calc(100%-2rem)] translate-x-[-50%] translate-y-[-50%] flex-col overflow-y-auto overscroll-contain rounded-lg border bg-background shadow-lg duration-200 outline-none data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95 data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95 sm:max-w-lg",
          className
        )}
        {...props}
        {...focusReturn}
      >
        <div
          data-slot="dialog-body"
          // The scroller. scroll-padding keeps a focused control clear of
          // the edges: its focus ring at the bottom, the pinned Close band
          // at the top (44px touch / 24px fine pointer, 12px from the top).
          className={cn(
            "grid min-h-0 flex-1 gap-4 overflow-y-auto overscroll-contain p-6 scroll-pt-16 scroll-pb-3 md:scroll-pt-10 md:pointer-coarse:scroll-pt-16",
            footer.length > 0 && "pb-4",
            bodyClassName
          )}
          // Radix's focus trap moves focus with preventScroll (Tab from
          // the last control wraps to the first one off-screen), so bring
          // a keyboard-focused control into the body's view here; nearest
          // honours the scroll-padding above and is a no-op when visible.
          // Pointer focus is left alone (scrolling between press and
          // release would move the control away from the pointer).
          onFocus={(event) => {
            const target = event.target
            if (
              target instanceof HTMLElement &&
              target !== event.currentTarget &&
              target.matches(":focus-visible")
            ) {
              target.scrollIntoView({ block: "nearest", inline: "nearest" })
            }
          }}
        >
          {body}
        </div>
        {footer}
        {showCloseButton && (
          <DialogPrimitive.Close
            data-slot="dialog-close"
            // VENDORED PATCH (R3): 44px close target below md. Story 71: a
            // 24px box from md up (WCAG 2.5.8; the bare 16px icon was axe
            // target-size, serious), the icon still 16px at the same spot.
            // MA-03: 44px on any touch screen, landscape phones included.
            // Story 80: pinned to the dialog, outside the scrolling body
            // (the body's scroll-padding-top keeps focus clear of it).
            className="absolute top-4 right-4 rounded-xs opacity-70 ring-offset-background transition-opacity hover:opacity-100 focus:ring-2 focus:ring-ring focus:ring-offset-2 focus:outline-hidden disabled:pointer-events-none data-[state=open]:bg-accent data-[state=open]:text-muted-foreground [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4 max-md:top-3 max-md:right-3 max-md:size-touch-target md:top-3 md:right-3 md:grid md:size-6 md:place-items-center md:pointer-coarse:size-touch-target"
          >
            <XIcon />
            <span className="sr-only">Close</span>
          </DialogPrimitive.Close>
        )}
      </DialogPrimitive.Content>
    </DialogPortal>
  )
}

function DialogHeader({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="dialog-header"
      // VENDORED PATCH (story 82, rc2 axe NEW-3): the Close is absolute
      // in the top-right corner, 12px in (44px on touch and below md,
      // 24px from md up with a fine pointer), and the header ran under
      // it: a long title's text sat beneath the X at 320 and 360 px.
      // The header reserves that corner so its text wraps clear of the
      // X: 36px (44 + 12 - the body's 24px padding, plus a 4px gap) on
      // touch and below md, symmetric while the text is centred (<sm);
      // 16px from md up with a fine pointer. wrap-anywhere lets an
      // unbreakable run (a path, `moduleid`/`link`) wrap instead of
      // widening the body.
      className={cn(
        "flex flex-col gap-2 text-center wrap-anywhere sm:text-left max-sm:px-9 sm:pr-9 md:pr-4 md:pointer-coarse:pr-9",
        className
      )}
      {...props}
    />
  )
}

function DialogFooter({
  className,
  showCloseButton = false,
  children,
  ...props
}: React.ComponentProps<"div"> & {
  showCloseButton?: boolean
}) {
  return (
    <div
      data-slot="dialog-footer"
      // VENDORED PATCH (R3, MA-03, story 80): DialogContent renders the
      // footer below its scrolling body, never inside it, so it is always
      // on screen and never covers content. Every action is a 44px target
      // on a touch screen at any width.
      className={cn(
        "flex shrink-0 flex-col-reverse gap-2 px-6 pb-6 sm:flex-row sm:justify-end pointer-coarse:*:min-h-touch-target",
        className
      )}
      {...props}
    >
      {children}
      {showCloseButton && (
        <DialogPrimitive.Close asChild>
          <Button variant="outline">Close</Button>
        </DialogPrimitive.Close>
      )}
    </div>
  )
}

function isDialogFooter(node: React.ReactNode): boolean {
  return React.isValidElement(node) && node.type === DialogFooter
}

function DialogTitle({
  className,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Title>) {
  return (
    <DialogPrimitive.Title
      data-slot="dialog-title"
      className={cn("text-lg leading-none font-semibold", className)}
      {...props}
    />
  )
}

function DialogDescription({
  className,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Description>) {
  return (
    <DialogPrimitive.Description
      data-slot="dialog-description"
      className={cn("text-sm text-muted-foreground", className)}
      {...props}
    />
  )
}

export {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogOverlay,
  DialogPortal,
  DialogTitle,
  DialogTrigger,
}
