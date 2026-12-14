import { zodResolver } from '@hookform/resolvers/zod';
import { nothing, type Part } from 'lit';
import { AsyncDirective, directive } from 'lit/async-directive.js';
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { useForm } from 'react-hook-form';
import { z } from 'zod';
import { Input, InputError } from '@/components/ui/Input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/Select';
import { m } from '@/i18n';
import { rounded } from './solidHandles';

// The solid editor's panels are Lit templates; these two directives put the
// shared Select and Input in them. Each keeps one React root per field and
// renders it again only when the field's data changes. Callbacks are read
// through `latest`, so a new closure on every panel render costs nothing.

export type Latest<P> = { current: P };

export type SelectOption = { value: string; label: string; disabled?: boolean };
export type SelectFieldProps = {
  ariaLabel: string;
  value: string;
  options: SelectOption[];
  /** Shown while `value` matches no option. */
  placeholder?: string;
  disabled?: boolean;
  onChange: (value: string) => void;
};

type Bounds =
  | { min: number; max: number; invalid?: string }
  | { min?: number; max?: number; invalid: string };
export type NumberFieldProps = Bounds & {
  ariaLabel: string;
  /** The panel's text for the field; a change from elsewhere shows in it. */
  value: string;
  step?: number | 'any';
  disabled?: boolean;
  name?: string;
  /** Every edit, as typed. */
  onInput?: (value: string) => void;
  /** On Enter, blur or a spinner step; the field then shows `value` again. */
  onCommit?: (value: string) => void;
};

abstract class ReactField<P extends object> extends AsyncDirective {
  private readonly host = document.createElement('span');
  private root: Root | null = null;
  private leaving: Root | null = null;
  private key = '';
  private readonly latest = { current: {} as P };
  protected abstract view(props: P, latest: Latest<P>): ReactNode;

  constructor(...args: ConstructorParameters<typeof AsyncDirective>) {
    super(...args);
    this.host.className = this.className();
  }
  protected abstract className(): string;

  render(_props: P): unknown {
    return nothing;
  }

  override update(_part: Part, [props]: [P]) {
    this.latest.current = props;
    // Functions drop out, so only the field's data decides a render.
    const key = JSON.stringify(props);
    if (!this.root) this.mount();
    else if (key !== this.key) this.root.render(this.view(props, this.latest));
    this.key = key;
    return this.host;
  }

  private mount() {
    this.root = this.leaving ?? createRoot(this.host);
    this.leaving = null;
    this.root.render(this.view(this.latest.current, this.latest));
  }

  // Unmounted after the event that removed the field, which may be this
  // field's own change.
  protected override disconnected() {
    this.leaving = this.root;
    this.root = null;
    queueMicrotask(() => {
      this.leaving?.unmount();
      this.leaving = null;
    });
  }

  protected override reconnected() {
    this.mount();
  }
}

export function SelectField({
  ariaLabel,
  value,
  options,
  placeholder,
  disabled,
  latest,
}: SelectFieldProps & { latest: Latest<SelectFieldProps> }) {
  const index = options.findIndex((option) => option.value === value);
  return (
    <Select
      disabled={disabled}
      onValueChange={(i) => {
        const picked = latest.current.options[Number(i)];
        if (picked) latest.current.onChange(picked.value);
      }}
      value={index < 0 ? '' : String(index)}
    >
      <SelectTrigger aria-label={ariaLabel} className="h-[30px] px-2">
        <SelectValue placeholder={placeholder} />
      </SelectTrigger>
      <SelectContent>
        {options.map((option, i) => (
          <SelectItem disabled={option.disabled} key={i} value={String(i)}>
            {option.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

const signed = (n: number) => rounded(n).replace('-', '−');

/** A finite number within the bounds given; empty is "not typed yet". */
function numberSchema(key: string, { min, max, invalid }: Bounds) {
  const message =
    invalid ??
    m.drawing_board_number_range({
      max: signed(max as number),
      min: signed(min as number),
    });
  return z.object({
    [key]: z.string().refine((text) => {
      if (!text.trim()) return true;
      const n = Number(text);
      return (
        Number.isFinite(n) &&
        (min === undefined || n >= min) &&
        (max === undefined || n <= max)
      );
    }, message),
  });
}

export function NumberField({
  latest,
  ...props
}: NumberFieldProps & { latest: Latest<NumberFieldProps> }) {
  const { ariaLabel, value, min, max, invalid, step, disabled, name } = props;
  // A field's DOM name is its form key: react-hook-form finds it by name.
  const key = name ?? 'value';
  const schema = useMemo(
    () => numberSchema(key, { invalid, max, min } as Bounds),
    [key, invalid, max, min]
  );
  const {
    register,
    setValue,
    getValues,
    formState: { errors },
  } = useForm<Record<string, string>>({
    defaultValues: { [key]: value },
    mode: 'onTouched',
    resolver: zodResolver(schema),
  });
  const { ref, onChange, ...field } = register(key);
  const input = useRef<HTMLInputElement | null>(null);
  const [commits, setCommits] = useState(0);
  const shown = useRef(value);
  // The panel's value changed for another reason (a drag, a reset), or a
  // commit settled it: show it, without touching focus or the caret.
  useEffect(() => {
    const changed = shown.current !== value;
    shown.current = value;
    if ((changed || commits) && getValues(key) !== value)
      setValue(key, value, { shouldValidate: true });
  }, [value, commits]);
  // A native change: Enter (through blur), blur or a spinner step.
  useEffect(() => {
    const element = input.current;
    if (!element) return;
    const commit = () => {
      const { onCommit } = latest.current;
      if (!onCommit) return;
      onCommit(element.value);
      setCommits((n) => n + 1);
    };
    element.addEventListener('change', commit);
    return () => element.removeEventListener('change', commit);
  }, [latest]);
  const error = errors[key]?.message;
  return (
    <>
      <Input
        {...field}
        aria-invalid={!!error}
        aria-label={ariaLabel}
        disabled={disabled}
        // A phone's decimal pad has no minus sign.
        inputMode={min !== undefined && min >= 0 ? 'decimal' : undefined}
        max={max}
        min={min}
        onChange={(event) => {
          onChange(event);
          latest.current.onInput?.(event.target.value);
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && latest.current.onCommit)
            event.currentTarget.blur();
        }}
        ref={(element: HTMLInputElement | null) => {
          ref(element);
          input.current = element;
        }}
        step={step}
        type="number"
        wrapperClassName="h-[30px] px-2"
      />
      {error && <InputError className="text-xs">{error}</InputError>}
    </>
  );
}

class SelectFieldDirective extends ReactField<SelectFieldProps> {
  protected className() {
    return 'capy-field capy-select-field';
  }
  protected view(props: SelectFieldProps, latest: Latest<SelectFieldProps>) {
    return <SelectField {...props} latest={latest} />;
  }
}

class NumberFieldDirective extends ReactField<NumberFieldProps> {
  protected className() {
    return 'capy-field capy-number-field';
  }
  protected view(props: NumberFieldProps, latest: Latest<NumberFieldProps>) {
    return <NumberField {...props} latest={latest} />;
  }
}

/** The shared Select in a Lit template. */
export const selectField = directive(SelectFieldDirective);
/** The shared number Input, checked against its bounds, in a Lit template. */
export const numberField = directive(NumberFieldDirective);

/** An open list is portalled to the page: a press on the canvas only closes it. */
export const fieldListOpen = () =>
  !!document.querySelector('[data-slot="select-content"]');
