import { cn } from '@/lib/cn';

export interface SegmentedOption<T extends string> {
  label: string;
  value: T;
}

/** A choice of 2–4 options side by side: a recessed track with an elevated
 * active thumb in Capy (`capy-components.css`), and a bordered split box in
 * Flat. */
export function SegmentedControl<T extends string>({
  className,
  disabled,
  label,
  onChange,
  options,
  value,
}: {
  className?: string;
  disabled?: boolean;
  label: string;
  onChange: (value: T) => void;
  options: readonly SegmentedOption<T>[];
  value: T;
}) {
  return (
    <div
      aria-label={label}
      className={cn(
        'grid w-full auto-cols-fr grid-flow-col overflow-hidden flat:rounded-(--radius-segmented) rounded-input border border-line sm:inline-grid sm:w-auto',
        className
      )}
      data-slot="segmented"
      role="group"
    >
      {options.map((option) => {
        const active = value === option.value;
        return (
          <button
            aria-pressed={active}
            className={cn(
              'h-[calc(var(--control-h)-2px)] whitespace-nowrap not-first:border-line not-first:border-l flat:px-2.5 px-5 flat:font-medium font-semibold flat:text-[13px] outline-none focus-visible:ring-2 focus-visible:ring-action focus-visible:ring-inset disabled:cursor-default disabled:opacity-50',
              active
                ? 'bg-action text-action-fg'
                : 'text-fg-secondary enabled:hover:bg-surface-hover-bg'
            )}
            data-slot="segmented-item"
            disabled={disabled}
            key={option.value}
            onClick={() => onChange(option.value)}
            type="button"
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}

/** A choice of two, side by side: full width on phones, its natural width from
 * sm, both sides as wide as the wider. As tall as an input or a select. */
export function TwoWaySwitch<T extends string>({
  className,
  disabled,
  label,
  onChange,
  options,
  value,
}: {
  className?: string;
  disabled?: boolean;
  label: string;
  onChange: (value: T) => void;
  options: readonly [SegmentedOption<T>, SegmentedOption<T>];
  value: T;
}) {
  return (
    <SegmentedControl
      className={className}
      disabled={disabled}
      label={label}
      onChange={onChange}
      options={options}
      value={value}
    />
  );
}
