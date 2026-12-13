import { cn } from '@/lib/cn';

export interface SegmentedOption<T extends string> {
  label: string;
  value: T;
}

/** A recessed track with an elevated active thumb (capy-components.css):
 * full width with even segments on phones, from sm as wide as its labels,
 * each segment its own width. As tall as an input or a select. */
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
      className={cn('w-full overflow-hidden sm:w-auto', className)}
      data-slot="segmented"
      role="group"
    >
      {options.map((option) => {
        const active = value === option.value;
        return (
          <button
            aria-pressed={active}
            className="whitespace-nowrap outline-none focus-visible:ring-2 focus-visible:ring-action focus-visible:ring-inset disabled:cursor-default disabled:opacity-50"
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

/** A SegmentedControl that takes exactly two options. */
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
