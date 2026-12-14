import { Anchor as MenuAnchor } from '@radix-ui/react-menu';
import { DropdownMenu as DropdownMenuPrimitive } from 'radix-ui';
import * as React from 'react';
import { useEditorHeld } from '@/features/collaboration/CollaborationHold';
import { cn } from '@/lib/cn';
import { onMenuCloseAutoFocus } from '@/lib/pressFeedback';
import { Icon } from './Icon';
import {
  focusReopenedSubmenu,
  guardMenuEvent,
  MenuOpenContext,
  useMenuOpenState,
} from './menuOpenState';

const useDropdownScope = DropdownMenuPrimitive.createDropdownMenuScope();
/** Where a subtree's menus open, when <body> is hidden from it: a slide's
 * film over the windowed show. */
export const MenuPortalContext = React.createContext<HTMLElement | null>(null);

/** A menu opens in the full-screen element (anything outside it is not
 * drawn), else its subtree's own place, else <body>. */
function useMenuContainer() {
  const own = React.useContext(MenuPortalContext);
  // share pages render on the server, where there is no document
  if (typeof document === 'undefined') return;
  return document.fullscreenElement ?? own ?? undefined;
}

const DropdownScopeContext = React.createContext<ReturnType<
  typeof useDropdownScope
> | null>(null);

function useDropdownMenuScope() {
  return React.useContext(DropdownScopeContext);
}

function DropdownMenu(
  props: React.ComponentProps<typeof DropdownMenuPrimitive.Root>
) {
  const [open, onOpenChange] = useMenuOpenState(props);
  const scope = useDropdownScope(undefined);
  return (
    <DropdownScopeContext.Provider value={scope}>
      <MenuOpenContext.Provider value={open}>
        <DropdownMenuPrimitive.Root
          {...scope}
          {...props}
          onOpenChange={onOpenChange}
        />
      </MenuOpenContext.Provider>
    </DropdownScopeContext.Provider>
  );
}

/** Radix opens on pointerdown and the open menu takes the pointer, so the
 * trigger loses `:active` before its press scale shows. `data-pressed` holds
 * that state until the pointer is released (see BASE_BUTTON_STYLE). */
function DropdownMenuTrigger({
  onPointerDown,
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.Trigger>) {
  const scope = useDropdownMenuScope();
  const [pressed, setPressed] = React.useState(false);
  return (
    <MenuAnchor asChild {...{ __scopeMenu: scope?.__scopeDropdownMenu }}>
      <span className="inline-flex min-w-0" data-slot="dropdown-menu-anchor">
        <DropdownMenuPrimitive.Trigger
          {...scope}
          data-pressed={pressed || undefined}
          data-slot="dropdown-menu-trigger"
          onPointerDown={(event) => {
            onPointerDown?.(event);
            if (event.button !== 0) return;
            setPressed(true);
            const release = () => {
              setPressed(false);
              window.removeEventListener('pointerup', release);
              window.removeEventListener('pointercancel', release);
            };
            window.addEventListener('pointerup', release);
            window.addEventListener('pointercancel', release);
          }}
          {...props}
        />
      </span>
    </MenuAnchor>
  );
}

/** Places the menu with no trigger, e.g. at a right-click point that moves
 * with the content under it (BlockContextMenu). */
function DropdownMenuAnchor(props: React.ComponentProps<typeof MenuAnchor>) {
  const scope = useDropdownMenuScope();
  return (
    <MenuAnchor {...props} {...{ __scopeMenu: scope?.__scopeDropdownMenu }} />
  );
}

function DropdownMenuContent({
  className,
  sideOffset = 4,
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.Content>) {
  const open = React.useContext(MenuOpenContext);
  const held = useEditorHeld();
  const scope = useDropdownMenuScope();
  const container = useMenuContainer();
  return (
    <DropdownMenuPrimitive.Portal {...scope} container={container}>
      <DropdownMenuPrimitive.Content
        {...scope}
        aria-hidden={!open || undefined}
        className={cn(
          'motion-anchored-popup z-50 min-w-40 overflow-hidden rounded-card border border-overlay-line bg-overlay p-1 text-fg shadow-pop outline-none',
          className
        )}
        data-slot="dropdown-menu-content"
        inert={!open || held}
        onCloseAutoFocus={onMenuCloseAutoFocus}
        sideOffset={sideOffset}
        {...props}
        onClickCapture={guardMenuEvent(open, props.onClickCapture)}
        onKeyDownCapture={guardMenuEvent(open, props.onKeyDownCapture)}
      />
    </DropdownMenuPrimitive.Portal>
  );
}

function DropdownMenuGroup(
  props: React.ComponentProps<typeof DropdownMenuPrimitive.Group>
) {
  return (
    <DropdownMenuPrimitive.Group
      {...useDropdownMenuScope()}
      data-slot="dropdown-menu-group"
      {...props}
    />
  );
}

function DropdownMenuItem({
  className,
  inset,
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.Item> & {
  inset?: boolean;
}) {
  return (
    <DropdownMenuPrimitive.Item
      {...useDropdownMenuScope()}
      className={cn(
        'relative flex cursor-default select-none items-center gap-2 rounded-button px-2 flat:pointer-fine:py-1.25 py-1.5 text-sm flat:pointer-fine:leading-5 outline-none',
        'focus:bg-overlay-hover data-[highlighted]:bg-overlay-hover',
        'data-[disabled]:pointer-events-none data-[disabled]:opacity-40',
        'data-[inset]:pl-8 [&_svg]:size-4.5 [&_svg]:shrink-0',
        className
      )}
      data-inset={inset || undefined}
      data-slot="dropdown-menu-item"
      {...props}
    />
  );
}

function DropdownMenuCheckboxItem({
  children,
  className,
  checked,
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.CheckboxItem>) {
  return (
    <DropdownMenuPrimitive.CheckboxItem
      {...useDropdownMenuScope()}
      checked={checked}
      className={cn(
        'relative flex cursor-default select-none items-center rounded-button flat:pointer-fine:py-1.25 py-1.5 pr-2 pl-8 text-sm flat:pointer-fine:leading-5 outline-none',
        'focus:bg-overlay-hover data-[highlighted]:bg-overlay-hover',
        'data-[disabled]:pointer-events-none data-[disabled]:opacity-40',
        className
      )}
      data-slot="dropdown-menu-checkbox-item"
      {...props}
    >
      <span className="pointer-events-none absolute left-2 flex size-4 items-center justify-center">
        <DropdownMenuPrimitive.ItemIndicator {...useDropdownMenuScope()}>
          <Icon className="size-4" name="check" />
        </DropdownMenuPrimitive.ItemIndicator>
      </span>
      {children}
    </DropdownMenuPrimitive.CheckboxItem>
  );
}

function DropdownMenuLabel({
  className,
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.Label>) {
  return (
    <DropdownMenuPrimitive.Label
      {...useDropdownMenuScope()}
      className={cn(
        'px-2.5 pt-1.5 pb-1 font-semibold text-fg-muted text-xs',
        className
      )}
      data-slot="dropdown-menu-label"
      {...props}
    />
  );
}

function DropdownMenuSeparator({
  className,
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.Separator>) {
  return (
    <DropdownMenuPrimitive.Separator
      {...useDropdownMenuScope()}
      className={cn(
        'pointer-events-none -mx-1 my-1 h-px bg-divider',
        className
      )}
      data-slot="dropdown-menu-separator"
      {...props}
    />
  );
}

function DropdownMenuSub(
  props: React.ComponentProps<typeof DropdownMenuPrimitive.Sub>
) {
  const parentOpen = React.useContext(MenuOpenContext);
  const [open, onOpenChange] = useMenuOpenState(props);
  return (
    <MenuOpenContext.Provider value={parentOpen && open}>
      <DropdownMenuPrimitive.Sub
        {...useDropdownMenuScope()}
        {...props}
        onOpenChange={onOpenChange}
      />
    </MenuOpenContext.Provider>
  );
}

function DropdownMenuSubTrigger({
  children,
  className,
  inset,
  onKeyDown,
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.SubTrigger> & {
  inset?: boolean;
}) {
  return (
    <DropdownMenuPrimitive.SubTrigger
      {...useDropdownMenuScope()}
      className={cn(
        'flex cursor-default select-none items-center gap-2 rounded-button px-2 flat:pointer-fine:py-1.25 py-1.5 text-sm flat:pointer-fine:leading-5 outline-none',
        'focus:bg-overlay-hover data-[highlighted]:bg-overlay-hover data-[state=open]:bg-overlay-hover',
        'data-[disabled]:pointer-events-none data-[inset]:pl-8 data-[disabled]:opacity-40',
        '[&_svg]:size-4.5 [&_svg]:shrink-0',
        className
      )}
      data-inset={inset || undefined}
      data-slot="dropdown-menu-sub-trigger"
      onKeyDown={(event) => {
        onKeyDown?.(event);
        focusReopenedSubmenu(event);
      }}
      {...props}
    >
      {children}
      <Icon className="ml-auto size-4.5 text-fg-muted" name="chevronRight" />
    </DropdownMenuPrimitive.SubTrigger>
  );
}

function DropdownMenuSubContent({
  className,
  sideOffset = 2,
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.SubContent>) {
  const open = React.useContext(MenuOpenContext);
  const held = useEditorHeld();
  const scope = useDropdownMenuScope();
  const container = useMenuContainer();
  return (
    <DropdownMenuPrimitive.Portal {...scope} container={container}>
      <DropdownMenuPrimitive.SubContent
        {...scope}
        aria-hidden={!open || undefined}
        className={cn(
          'motion-anchored-popup z-50 min-w-40 overflow-hidden rounded-card border border-overlay-line bg-overlay p-1 text-fg shadow-pop outline-none',
          className
        )}
        data-slot="dropdown-menu-sub-content"
        inert={!open || held}
        sideOffset={sideOffset}
        {...props}
        onClickCapture={guardMenuEvent(open, props.onClickCapture)}
        onKeyDownCapture={guardMenuEvent(open, props.onKeyDownCapture)}
      />
    </DropdownMenuPrimitive.Portal>
  );
}

export {
  DropdownMenu,
  DropdownMenuAnchor,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
};
