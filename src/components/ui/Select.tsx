import * as SelectPrimitive from '@radix-ui/react-select';
import { cva, type VariantProps } from 'class-variance-authority';
import type * as React from 'react';
import { useEditorHeld } from '@/features/collaboration/CollaborationHold';

import { cn } from '@/lib/cn';
import { Spinner } from './feedback';
import { Icon, type IconName } from './Icon';

function Select({
  ...props
}: React.ComponentProps<typeof SelectPrimitive.Root>) {
  return <SelectPrimitive.Root data-slot="select" {...props} />;
}

function SelectGroup({
  className,
  ...props
}: React.ComponentProps<typeof SelectPrimitive.Group>) {
  return (
    <SelectPrimitive.Group
      className={cn('scroll-my-1', className)}
      data-slot="select-group"
      {...props}
    />
  );
}

function SelectValue({
  ...props
}: React.ComponentProps<typeof SelectPrimitive.Value>) {
  // Radix drops className here; SelectTrigger styles it by data-slot.
  return <SelectPrimitive.Value data-slot="select-value" {...props} />;
}

// The value span shrinks and truncates so a long value never pushes the
// chevron out of the trigger.
const selectTriggerVariants = cva(
  'group/select-trigger flex w-full items-center justify-between gap-2 bg-field text-left text-fg hover:border-line-strong focus-visible:border-line-strong disabled:cursor-not-allowed disabled:bg-field-disabled disabled:text-fg-muted data-[state=open]:border-line-strong *:data-[slot=select-value]:min-w-0 *:data-[slot=select-value]:truncate',
  {
    defaultVariants: {
      size: 'md',
      variant: 'border',
    },
    variants: {
      // At the end of a SettingRow: the sharing tab's 144px on phones, long
      // values ellipsized (the list shows them whole); from sm 224px, or in
      // Capy sized to its value within 100–248px (capy-components.css, Epo
      // 2026-12-12).
      layout: {
        row: 'w-36 shrink-0 sm:w-56',
      },
      size: {
        // Button and Input md's height.
        md: 'h-(--control-h) px-3.25 py-0',
        sm: 'px-2.5 pt-2 pb-0.5 text-xs',
      },
      variant: {
        border:
          'flat:rounded-(--radius-select) rounded-input border border-line',
        ghost: 'border-none',
        'ghost-hover': 'rounded-input bg-surface hover:bg-surface-hover-bg',
        underline: 'border-line border-b',
      },
    },
  }
);

function SelectTrigger({
  className,
  layout,
  size = 'md',
  variant = 'border',
  loading = false,
  children,
  showDownIcon = true,
  ...props
}: React.ComponentProps<typeof SelectPrimitive.Trigger> &
  VariantProps<typeof selectTriggerVariants> & {
    loading?: boolean;
    showDownIcon?: boolean;
  }) {
  return (
    <SelectPrimitive.Trigger
      className={cn(
        selectTriggerVariants({ layout, size, variant }),
        className
      )}
      data-layout={layout || undefined}
      data-loading={loading || undefined}
      data-size={size}
      data-slot="select-trigger"
      data-variant={variant}
      {...props}
    >
      {children}
      {loading ? (
        <Spinner className="size-4 shrink-0 text-fg-muted" />
      ) : showDownIcon ? (
        <SelectPrimitive.Icon asChild>
          <Icon
            className="size-4 shrink-0 -translate-y-px text-fg-muted transition-transform duration-(--motion-duration-fast) ease-(--motion-ease-in-out) group-data-[state=open]/select-trigger:rotate-180"
            name="chevronDown"
          />
        </SelectPrimitive.Icon>
      ) : null}
    </SelectPrimitive.Trigger>
  );
}

function SelectContent({
  className,
  children,
  position = 'popper',
  align = 'center',
  variant,
  ...props
}: React.ComponentProps<typeof SelectPrimitive.Content> & {
  /** The editor toolbar popover look with compact rows. Pair with
   * SelectItem size="menu". */
  variant?: 'menu';
}) {
  const held = useEditorHeld();
  return (
    <SelectPrimitive.Portal>
      <SelectPrimitive.Content
        align={align}
        className={cn(
          'motion-popup data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 relative z-100 max-h-(--radix-select-content-available-height) min-w-36 origin-(--radix-select-content-transform-origin) overflow-y-auto overflow-x-hidden rounded-button border border-overlay-line bg-overlay shadow-pop data-[align-trigger=true]:animate-none',
          // At least the trigger's width, padding and border included.
          position === 'popper' &&
            'min-w-[max(--spacing(36),var(--radix-select-trigger-width))] data-[side=left]:-translate-x-1 data-[side=right]:translate-x-1 data-[side=bottom]:translate-y-1 data-[side=top]:-translate-y-1',
          // The same inset as Menu, so rows sit evenly inside the border.
          'px-1 flat:pointer-fine:py-1 py-1.5',
          variant === 'menu' &&
            'min-w-[max(--spacing(44),var(--radix-select-trigger-width))] rounded-lg',
          className
        )}
        data-align-trigger={position === 'item-aligned'}
        data-slot="select-content"
        inert={held}
        position={position}
        {...props}
      >
        <SelectScrollUpButton />
        <SelectPrimitive.Viewport
          className="data-[position=popper]:h-(--radix-select-trigger-height) data-[position=popper]:w-full"
          data-position={position}
        >
          {children}
        </SelectPrimitive.Viewport>
        <SelectScrollDownButton />
      </SelectPrimitive.Content>
    </SelectPrimitive.Portal>
  );
}

function SelectLabel({
  className,
  ...props
}: React.ComponentProps<typeof SelectPrimitive.Label>) {
  return (
    <SelectPrimitive.Label
      className={cn('t-label px-1.5 py-1', className)}
      data-slot="select-label"
      {...props}
    />
  );
}

const selectItemVariants = cva(
  "relative flex w-full cursor-pointer select-none items-center gap-1.5 rounded-button bg-overlay text-left font-medium text-fg outline-hidden transition-colors hover:bg-overlay-hover disabled:opacity-40 data-disabled:pointer-events-none [&_svg:not([class*='size-'])]:size-4 [&_svg]:pointer-events-none [&_svg]:shrink-0 *:[span]:last:flex *:[span]:last:items-center *:[span]:last:gap-2",
  {
    defaultVariants: {
      size: 'md',
    },
    variants: {
      size: {
        // Menu's rows, with room on the right for the check.
        md: 'flat:pointer-fine:py-1 py-2 pr-8 pl-2.5 flat:pointer-fine:text-sm flat:pointer-fine:leading-5 leading-(--body-line-height)',
        // Matches ToolbarPopoverItem.
        menu: 'h-7 rounded-lg py-0 pr-8 pl-2 text-sm leading-(--body-line-height) hover:bg-surface-hover-bg/80 data-highlighted:bg-surface-hover-bg/80',
        sm: 'px-2.5 flat:pointer-fine:py-1.5 py-2 text-xs',
      },
    },
  }
);

function SelectItem({
  className,
  children,
  disabled,
  size = 'md',
  iconAndValue,
  hint,
  ...props
}: React.ComponentProps<typeof SelectPrimitive.Item> &
  VariantProps<typeof selectItemVariants> & {
    iconAndValue?: {
      icon: IconName;
      label: string;
    };
    /** Shown in the list only; the trigger shows just the item text. */
    hint?: React.ReactNode;
  }) {
  return (
    <SelectPrimitive.Item
      className={cn(
        selectItemVariants({ size }),
        disabled && 'opacity-50',
        className
      )}
      data-size={size}
      data-slot="select-item"
      disabled={disabled}
      {...props}
    >
      <div className="pointer-events-none absolute right-2.5 flex size-4 items-center justify-center font-medium">
        <SelectPrimitive.ItemIndicator>
          <Icon className="pointer-events-none" name="check" />
        </SelectPrimitive.ItemIndicator>
      </div>
      <SelectPrimitive.ItemText>
        {iconAndValue ? (
          <div className="flex items-center gap-2">
            <Icon
              className="size-4.5 -translate-y-px"
              name={iconAndValue.icon}
            />
            <span>{iconAndValue.label}</span>
          </div>
        ) : (
          children
        )}
      </SelectPrimitive.ItemText>
      {hint && <span className="ml-2 text-fg-muted">{hint}</span>}
    </SelectPrimitive.Item>
  );
}

function SelectSeparator({
  className,
  ...props
}: React.ComponentProps<typeof SelectPrimitive.Separator>) {
  return (
    <SelectPrimitive.Separator
      className={cn(
        'pointer-events-none -mx-1 my-0 h-px bg-divider',
        className
      )}
      data-slot="select-separator"
      {...props}
    />
  );
}

function SelectScrollUpButton({
  className,
  ...props
}: React.ComponentProps<typeof SelectPrimitive.ScrollUpButton>) {
  return (
    <SelectPrimitive.ScrollUpButton
      className={cn(
        "z-10 flex cursor-default items-center justify-center py-1 [&_svg:not([class*='size-'])]:size-4",
        className
      )}
      data-slot="select-scroll-up-button"
      {...props}
    >
      <Icon name="chevronUp" />
    </SelectPrimitive.ScrollUpButton>
  );
}

function SelectScrollDownButton({
  className,
  ...props
}: React.ComponentProps<typeof SelectPrimitive.ScrollDownButton>) {
  return (
    <SelectPrimitive.ScrollDownButton
      className={cn(
        "z-10 flex cursor-default items-center justify-center py-1 [&_svg:not([class*='size-'])]:size-4",
        className
      )}
      data-slot="select-scroll-down-button"
      {...props}
    >
      <Icon name="chevronDown" />
    </SelectPrimitive.ScrollDownButton>
  );
}

export {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectScrollDownButton,
  SelectScrollUpButton,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
  selectTriggerVariants,
};
