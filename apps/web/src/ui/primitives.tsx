/**
 * Accessible primitives for the shell, adapted from shadcn/ui (new-york v4) on Radix: tooltip,
 * popover, dialog and dropdown menu, styled with the workstation's dark tokens.
 */
import { XIcon, CheckIcon, ChevronRightIcon } from 'lucide-react';
import { Dialog as DialogPrimitive, DropdownMenu as MenuPrimitive, Popover as PopoverPrimitive, Tooltip as TooltipPrimitive } from 'radix-ui';
import type { ComponentProps, ReactNode } from 'react';

import { cn } from './cn.ts';

const SURFACE = 'rounded-xl border border-edge-strong/70 bg-panel-raised text-ink shadow-[0_12px_32px_rgba(0,0,0,0.55)]';
/** On a phone a dialog is a sheet at the bottom edge, as wide as the screen. */
const PHONE_SHEET =
  'phone:top-auto phone:bottom-0 phone:left-0 phone:max-h-[calc(var(--phone-height)-env(safe-area-inset-top)-24px)] phone:w-full phone:max-w-none phone:translate-x-0 phone:rounded-t-[20px] phone:rounded-b-none phone:border-x-0 phone:border-b-0 phone:pb-[env(safe-area-inset-bottom)] phone:mb-(--keyboard) phone:data-[state=open]:animate-slide-up';

export function TooltipProvider({ delayDuration = 350, ...props }: ComponentProps<typeof TooltipPrimitive.Provider>) {
  return <TooltipPrimitive.Provider delayDuration={delayDuration} skipDelayDuration={150} {...props} />;
}

/** A hover and focus label; `side` defaults to below the trigger. */
export function Tip({
  label,
  side = 'bottom',
  shortcut,
  children,
}: {
  label: ReactNode;
  side?: 'top' | 'right' | 'bottom' | 'left';
  shortcut?: string;
  children: ReactNode;
}) {
  return (
    <TooltipPrimitive.Root>
      <TooltipPrimitive.Trigger asChild>{children}</TooltipPrimitive.Trigger>
      <TooltipPrimitive.Portal>
        <TooltipPrimitive.Content
          side={side}
          sideOffset={6}
          className="z-[70] flex items-center gap-2 rounded-md bg-edge-strong px-2 py-1 text-xs text-ink shadow-lg data-[state=delayed-open]:animate-pop-in"
        >
          {label}
          {shortcut !== undefined && <kbd className="font-sans text-[12px] text-ink-muted">{shortcut}</kbd>}
        </TooltipPrimitive.Content>
      </TooltipPrimitive.Portal>
    </TooltipPrimitive.Root>
  );
}

export const Popover = PopoverPrimitive.Root;
export const PopoverTrigger = PopoverPrimitive.Trigger;
export const PopoverAnchor = PopoverPrimitive.Anchor;

export function PopoverContent({ className, align = 'start', sideOffset = 6, ...props }: ComponentProps<typeof PopoverPrimitive.Content>) {
  return (
    <PopoverPrimitive.Portal forceMount={props.forceMount}>
      <PopoverPrimitive.Content
        align={align}
        sideOffset={sideOffset}
        collisionPadding={8}
        className={cn(SURFACE, 'z-[65] p-1 outline-none data-[state=open]:animate-pop-in data-[state=closed]:hidden', className)}
        {...props}
      />
    </PopoverPrimitive.Portal>
  );
}

export const Dialog = DialogPrimitive.Root;
export const DialogTitle = DialogPrimitive.Title;
export const DialogDescription = DialogPrimitive.Description;
export const DialogClose = DialogPrimitive.Close;

export function DialogContent({
  className,
  children,
  title,
  description,
  dim = true,
  bar,
  ...props
}: ComponentProps<typeof DialogPrimitive.Content> & {
  title: string;
  description?: string;
  /** `false` keeps the page visible behind it: settings that show on the chart as they change. */
  dim?: boolean;
  /** More for the title bar: the handle of a window that can be moved. */
  bar?: ComponentProps<'div'> | undefined;
}) {
  return (
    <DialogPrimitive.Portal>
      <DialogPrimitive.Overlay className={cn('fixed inset-0 z-[60]', dim ? 'bg-black/55' : 'bg-transparent')} />
      <DialogPrimitive.Content
        className={cn(
          SURFACE,
          'touch fixed top-[12vh] left-1/2 z-[60] flex max-h-[76vh] w-[min(640px,calc(100vw-2rem))] -translate-x-1/2 flex-col outline-none data-[state=open]:animate-pop-in',
          PHONE_SHEET,
          className,
        )}
        {...props}
      >
        <div {...bar} className={cn('flex h-12 shrink-0 items-center gap-2 pr-2.5 pl-4 phone:h-14 phone:pl-5', bar?.className)}>
          <DialogPrimitive.Title className="text-sm font-semibold text-ink phone:text-[18px]">{title}</DialogPrimitive.Title>
          {description === undefined ? (
            <DialogPrimitive.Description className="sr-only">{title}</DialogPrimitive.Description>
          ) : (
            <DialogPrimitive.Description className="truncate text-xs text-ink-muted">{description}</DialogPrimitive.Description>
          )}
          <DialogPrimitive.Close
            aria-label="Close"
            className="ml-auto grid size-7 place-items-center rounded text-ink-muted hover:bg-panel-hover hover:text-ink phone:size-10 phone:rounded-full"
          >
            <XIcon className="size-4 phone:size-5" />
          </DialogPrimitive.Close>
        </div>
        {children}
      </DialogPrimitive.Content>
    </DialogPrimitive.Portal>
  );
}

export const Menu = MenuPrimitive.Root;
export const MenuTrigger = MenuPrimitive.Trigger;
export const MenuGroup = MenuPrimitive.Group;
export const MenuSub = MenuPrimitive.Sub;
export const MenuRadioGroup = MenuPrimitive.RadioGroup;

/** A menu opened at the pointer: a right click, or a button on the chart. `at` is the window position, `null` when closed. */
export function PointerMenu({ at, onClose, children, ...props }: { at: { x: number; y: number } | null; onClose: () => void } & Omit<ComponentProps<typeof MenuContent>, 'align' | 'sideOffset'>) {
  return (
    <Menu open={at !== null} onOpenChange={(open) => !open && onClose()} modal={false}>
      <MenuTrigger asChild>
        <span aria-hidden="true" className="pointer-events-none fixed size-0" style={at === null ? { display: 'none' } : { left: at.x, top: at.y }} />
      </MenuTrigger>
      {at !== null && (
        // A new position is a new menu, so a second right click moves it.
        <MenuContent key={`${at.x},${at.y}`} align="start" sideOffset={2} onCloseAutoFocus={(e) => e.preventDefault()} onContextMenu={(e) => e.preventDefault()} {...props}>
          {children}
        </MenuContent>
      )}
    </Menu>
  );
}

/** The keys of a menu item, at its right edge. */
export function MenuShortcut({ children }: { children: ReactNode }) {
  return <span className="ml-auto pl-6 text-[12px] text-ink-faint phone:hidden">{children}</span>;
}

export function MenuContent({ className, sideOffset = 6, align = 'start', ...props }: ComponentProps<typeof MenuPrimitive.Content>) {
  return (
    <MenuPrimitive.Portal>
      <MenuPrimitive.Content
        sideOffset={sideOffset}
        align={align}
        collisionPadding={8}
        className={cn(
          SURFACE,
          'z-[65] max-h-(--radix-dropdown-menu-content-available-height) min-w-40 overflow-y-auto p-1 data-[state=open]:animate-pop-in',
          className,
        )}
        {...props}
      />
    </MenuPrimitive.Portal>
  );
}

const ITEM =
  'relative flex h-8 phone:h-11 phone:text-[15px] cursor-default items-center gap-2.5 rounded-lg px-2 text-[14px] text-ink outline-none select-none data-[disabled]:pointer-events-none data-[disabled]:opacity-40 data-[highlighted]:bg-panel-hover [&_svg]:size-4 [&_svg]:shrink-0 [&_svg]:text-ink-muted';

export function MenuItem({ className, ...props }: ComponentProps<typeof MenuPrimitive.Item>) {
  return <MenuPrimitive.Item className={cn(ITEM, className)} {...props} />;
}

export function MenuCheckboxItem({ className, children, ...props }: ComponentProps<typeof MenuPrimitive.CheckboxItem>) {
  return (
    <MenuPrimitive.CheckboxItem className={cn(ITEM, 'pr-8', className)} {...props}>
      {children}
      <MenuPrimitive.ItemIndicator className="absolute right-2">
        <CheckIcon className="text-accent!" />
      </MenuPrimitive.ItemIndicator>
    </MenuPrimitive.CheckboxItem>
  );
}

export function MenuRadioItem({ className, children, ...props }: ComponentProps<typeof MenuPrimitive.RadioItem>) {
  return (
    <MenuPrimitive.RadioItem className={cn(ITEM, 'pr-8 data-[state=checked]:text-accent', className)} {...props}>
      {children}
      <MenuPrimitive.ItemIndicator className="absolute right-2">
        <CheckIcon className="text-accent!" />
      </MenuPrimitive.ItemIndicator>
    </MenuPrimitive.RadioItem>
  );
}

export function MenuLabel({ className, ...props }: ComponentProps<typeof MenuPrimitive.Label>) {
  return <MenuPrimitive.Label className={cn('px-2 pt-2 pb-1 text-[12px] font-medium text-ink-faint', className)} {...props} />;
}

export function MenuSeparator({ className, ...props }: ComponentProps<typeof MenuPrimitive.Separator>) {
  return <MenuPrimitive.Separator className={cn('-mx-1 my-1 h-px bg-panel-edge', className)} {...props} />;
}

export function MenuSubTrigger({ className, children, ...props }: ComponentProps<typeof MenuPrimitive.SubTrigger>) {
  return (
    <MenuPrimitive.SubTrigger className={cn(ITEM, 'data-[state=open]:bg-panel-hover', className)} {...props}>
      {children}
      <ChevronRightIcon className="ml-auto" />
    </MenuPrimitive.SubTrigger>
  );
}

export function MenuSubContent({ className, ...props }: ComponentProps<typeof MenuPrimitive.SubContent>) {
  return (
    <MenuPrimitive.Portal>
      <MenuPrimitive.SubContent className={cn(SURFACE, 'z-[65] min-w-40 p-1 data-[state=open]:animate-pop-in', className)} {...props} />
    </MenuPrimitive.Portal>
  );
}
