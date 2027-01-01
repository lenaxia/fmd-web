import * as React from "react"
import { Command as CommandPrimitive } from "cmdk"
import { cn } from "cn"
import { SearchIcon } from "lucide-react"

import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"

function Command({
  className,
  ...props
}: React.ComponentProps<typeof CommandPrimitive>) {
  return (
    <CommandPrimitive
      data-slot="command"
      className={cn(
        "flex h-full w-full flex-col overflow-hidden rounded-md bg-popover text-popover-foreground",
        className
      )}
      {...props}
    />
  )
}

function CommandDialog({
  title = "Command Palette",
  description = "Search for a command to run...",
  children,
  className,
  showCloseButton = true,
  ...props
}: React.ComponentProps<typeof Dialog> & {
  title?: string
  description?: string
  className?: string
  showCloseButton?: boolean
}) {
  return (
    <Dialog {...props}>
      <DialogHeader className="sr-only">
        <DialogTitle>{title}</DialogTitle>
        <DialogDescription>{description}</DialogDescription>
      </DialogHeader>
      <DialogContent
        className={cn("overflow-hidden p-0", className)}
        bodyClassName="p-0"
        showCloseButton={showCloseButton}
      >
        {/* VENDORED PATCH (story 81): the search row stops short of the
            dialog's Close (12px from the edge: 44px on touch and below
            md, 24px from md up), which otherwise sat over the input's
            right end. */}
        <Command className={cn(
          showCloseButton && "**:data-[slot=command-input-wrapper]:pr-16 md:**:data-[slot=command-input-wrapper]:pr-10 md:pointer-coarse:**:data-[slot=command-input-wrapper]:pr-16",
          "**:data-[slot=command-input-wrapper]:h-12 [&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:font-medium [&_[cmdk-group-heading]]:text-muted-foreground [&_[cmdk-group]]:px-2 [&_[cmdk-group]:not([hidden])_~[cmdk-group]]:pt-0 [&_[cmdk-input-wrapper]_svg]:h-5 [&_[cmdk-input-wrapper]_svg]:w-5 [&_[cmdk-input]]:h-12 [&_[cmdk-item]]:px-2 [&_[cmdk-item]]:py-3 [&_[cmdk-item]_svg]:h-5 [&_[cmdk-item]_svg]:w-5")}>
          {children}
        </Command>
      </DialogContent>
    </Dialog>
  )
}

/**
 * VENDORED PATCH (axe aria-valid-attr-value, critical — stories 55, 77):
 * cmdk 1.1.1 computes `aria-activedescendant` in a layout effect that
 * runs before the newly selected option is marked, so after a query
 * change it keeps naming the previous option — often one the filter just
 * removed (an id no element carries). cmdk puts the same value on the
 * input (combobox) AND on the list (listbox): story 55 healed only the
 * input, so a query typed key by key left the listbox pointing at a
 * removed option (MA-01). Keep the attribute on BOTH elements on the
 * option that is actually selected (`aria-selected="true"`), or drop it.
 */
function useActiveDescendantSync(input: React.RefObject<HTMLInputElement | null>): void {
  React.useEffect(() => {
    const field = input.current
    const root = field?.closest("[cmdk-root]")
    if (field === null || field === undefined || root === null || root === undefined) {
      return
    }
    const ownLists = (): Element[] =>
      Array.from(root.querySelectorAll("[cmdk-list]")).filter((list) => list.closest("[cmdk-root]") === root)
    const syncOne = (element: Element, id: string): void => {
      if (id === "") {
        if (element.hasAttribute("aria-activedescendant")) element.removeAttribute("aria-activedescendant")
      } else if (element.getAttribute("aria-activedescendant") !== id) {
        element.setAttribute("aria-activedescendant", id)
      }
    }
    const sync = (): void => {
      const selected = root.querySelector('[cmdk-item][aria-selected="true"]')
      const id = selected?.id ?? ""
      syncOne(field, id)
      for (const list of ownLists()) syncOne(list, id)
    }
    const observer = new MutationObserver(sync)
    observer.observe(root, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["aria-selected", "aria-activedescendant"],
    })
    sync()
    return () => {
      observer.disconnect()
    }
  }, [input])
}

function CommandInput({
  className,
  ...props
}: React.ComponentProps<typeof CommandPrimitive.Input>) {
  const inputRef = React.useRef<HTMLInputElement>(null)
  useActiveDescendantSync(inputRef)
  return (
    <div
      data-slot="command-input-wrapper"
      className="flex h-9 items-center gap-2 border-b px-3"
    >
      <SearchIcon className="size-4 shrink-0 opacity-50" />
      <CommandPrimitive.Input
        ref={inputRef}
        data-slot="command-input"
        className={cn(
          "flex h-10 w-full rounded-md bg-transparent py-3 text-sm outline-hidden placeholder:text-muted-foreground disabled:cursor-not-allowed disabled:opacity-50",
          className
        )}
        {...props}
      />
    </div>
  )
}

/**
 * VENDORED PATCH (axe aria-required-children, critical — story 71): the
 * shadcn recipe puts `<CommandEmpty>` INSIDE the list, which cmdk renders
 * as `role="listbox"`. With no match the listbox then holds only its
 * hidden groups and the empty message — text a listbox may not own. The
 * empty state is now the list's `empty` prop and renders AFTER the
 * listbox, in a polite live region, so a screen reader also hears it.
 * `CommandEmpty` is no longer exported: it cannot be put back inside.
 */
function CommandList({
  className,
  empty,
  ...props
}: React.ComponentProps<typeof CommandPrimitive.List> & {
  empty?: React.ReactNode
}) {
  return (
    <>
      <CommandPrimitive.List
        data-slot="command-list"
        className={cn(
          "max-h-[300px] scroll-py-1 overflow-x-hidden overflow-y-auto",
          className
        )}
        {...props}
      />
      {empty !== undefined ? (
        <div role="status" data-slot="command-empty-status">
          <CommandPrimitive.Empty
            data-slot="command-empty"
            className="py-6 text-center text-sm"
          >
            {empty}
          </CommandPrimitive.Empty>
        </div>
      ) : null}
    </>
  )
}

function CommandGroup({
  className,
  ...props
}: React.ComponentProps<typeof CommandPrimitive.Group>) {
  return (
    <CommandPrimitive.Group
      data-slot="command-group"
      className={cn(
        "overflow-hidden p-1 text-foreground [&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:py-1.5 [&_[cmdk-group-heading]]:text-xs [&_[cmdk-group-heading]]:font-medium [&_[cmdk-group-heading]]:text-muted-foreground",
        className
      )}
      {...props}
    />
  )
}

function CommandSeparator({
  className,
  ...props
}: React.ComponentProps<typeof CommandPrimitive.Separator>) {
  return (
    <CommandPrimitive.Separator
      data-slot="command-separator"
      className={cn("-mx-1 h-px bg-border", className)}
      {...props}
    />
  )
}

function CommandItem({
  className,
  ...props
}: React.ComponentProps<typeof CommandPrimitive.Item>) {
  return (
    <CommandPrimitive.Item
      data-slot="command-item"
      className={cn(
        // VENDORED PATCH (R3 mobile parity): palette items are tappables.
        "max-md:min-h-touch-target",
        "relative flex cursor-default items-center gap-2 rounded-sm px-2 py-1.5 text-sm outline-hidden select-none data-[disabled=true]:pointer-events-none data-[disabled=true]:opacity-50 data-[selected=true]:bg-accent data-[selected=true]:text-accent-foreground [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4 [&_svg:not([class*='text-'])]:text-muted-foreground",
        className
      )}
      {...props}
    />
  )
}

function CommandShortcut({
  className,
  ...props
}: React.ComponentProps<"span">) {
  return (
    <span
      data-slot="command-shortcut"
      className={cn(
        "ml-auto text-xs tracking-widest text-muted-foreground",
        className
      )}
      {...props}
    />
  )
}

export {
  Command,
  CommandDialog,
  CommandInput,
  CommandList,
  CommandGroup,
  CommandItem,
  CommandShortcut,
  CommandSeparator,
}
