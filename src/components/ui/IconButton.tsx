import { Slot, Slottable } from '@radix-ui/react-slot';
import { cva, type VariantProps } from 'class-variance-authority';
import { PendingDot } from '@/components/ui/PendingDot';
import { cn } from '@/lib/cn';
import { BASE_BUTTON_STYLE } from './Button';
import { Icon, type IconName } from './Icon';
import { ButtonTooltip } from './Tooltip';

const iconButtonVariants = cva(BASE_BUTTON_STYLE, {
  defaultVariants: {
    size: 'md',
    variant: 'ghost',
  },
  variants: {
    size: {
      lg: 'p-2.5 [&>svg]:size-6',
      md: 'p-2.5 [&>svg]:size-5',
      sm: 'p-2.5 [&>svg]:size-4.5',
      // ToolbarButton's box and icon (--toolbar-button, --toolbar-icon).
      toolbar: 'size-(--toolbar-button) [&>svg]:size-(--toolbar-icon)',
      xs: 'p-1 [&>svg]:size-4.5',
    },
    variant: {
      accent:
        'bg-action-accent text-action-accent-fg [--press-tint:0.22] hover:bg-action-accent-hover',
      'accent-light':
        'bg-tint-accent-1 text-tint-accent-1-fg hover:bg-action-accent/30',
      'danger-light': 'bg-transparent text-tint-error-fg hover:bg-tint-error',
      dark: 'bg-action text-action-fg outline-offset-2 [--press-tint:0.22] hover:bg-action-hover focus-visible:outline-2 focus-visible:outline-action focus-visible:ring-0',
      ghost: 'bg-transparent text-fg',
      'ghost-hover': 'bg-transparent text-fg hover:bg-surface-hover-bg',
      outline:
        'border border-line bg-surface text-fg hover:bg-surface-hover-bg',
      page: 'bg-page text-fg hover:bg-page-hover',
      surface: 'bg-surface text-fg hover:bg-surface-hover-bg',
      'surface-dark': 'bg-surface-dark text-fg hover:bg-surface-dark-hover-bg',
    },
  },
});

export interface IconButtonProps
  extends React.ComponentProps<'button'>,
    VariantProps<typeof iconButtonVariants> {
  asChild?: boolean;
  dot?: boolean;
  icon: IconName;
  iconClassName?: string;
  label?: string;
  shortcut?: string;
  strokeWidth?: number;
  /** When true, uses `label`. When a string, uses that text. */
  tooltip?: boolean | string;
  tooltipSide?: 'top' | 'bottom';
}

export function IconButton({
  icon,
  variant,
  size,
  dot,
  strokeWidth,
  label,
  shortcut,
  tooltip,
  tooltipSide = 'top',
  children,
  className,
  iconClassName,
  ...rest
}: IconButtonProps) {
  const Tag = rest.asChild ? Slot : 'button';
  const tooltipLabel = tooltip === true ? label : tooltip || undefined;
  const button = (
    <Tag
      aria-label={label ?? rest['aria-label']}
      className={cn(iconButtonVariants({ size, variant }), className)}
      data-size={size}
      data-slot="iconbutton"
      data-variant={variant}
      {...rest}
    >
      {/* With asChild (a Link) the icon and dot go inside the child. */}
      <Slottable child={children}>
        {(content) => (
          <>
            <Icon
              className={iconClassName}
              name={icon}
              strokeWidth={strokeWidth}
            />
            {content}
            {dot && <PendingDot className="top-1 right-1" />}
          </>
        )}
      </Slottable>
    </Tag>
  );

  if (!tooltipLabel || rest.asChild) return button;

  return (
    <ButtonTooltip label={tooltipLabel} shortcut={shortcut} side={tooltipSide}>
      {button}
    </ButtonTooltip>
  );
}
