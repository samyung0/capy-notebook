import { parseHTML } from 'linkedom';
import { act, type ReactNode } from 'react';
import { expect, it, vi } from 'vitest';
import { getLocale, m } from '@/i18n';
import type { NumberFieldProps, SelectFieldProps } from './solidFields';

getLocale();
const { document, window } = parseHTML(
  '<!doctype html><html><body><main></main></body></html>'
);
// react-hook-form's setValue asks whether a field's ref is an HTMLElement.
Object.assign(globalThis, {
  document,
  HTMLElement: window.HTMLElement,
  IS_REACT_ACT_ENVIRONMENT: true,
  window,
});
// React reads `oninput` on the document to know input events exist.
Object.assign(document, { oninput: null });

// linkedom has no layout for Radix: the items render in place, and the test
// picks one through the list's own change handler.
const pick = vi.hoisted(() => ({ current: (_: string) => {} }));
vi.mock('@/components/ui/Select', () => ({
  Select: ({
    children,
    onValueChange,
  }: {
    children: ReactNode;
    onValueChange: (value: string) => void;
  }) => {
    pick.current = onValueChange;
    return children;
  },
  SelectContent: ({ children }: { children: ReactNode }) => children,
  SelectItem: ({ children }: { children: ReactNode }) => (
    <p data-item>{children}</p>
  ),
  SelectTrigger: ({ children }: { children: ReactNode }) => children,
  SelectValue: () => null,
}));

const { createRoot } = await import('react-dom/client');
const { NumberField, SelectField } = await import('./solidFields');
const host = document.querySelector('main') as unknown as HTMLElement;

it('passes the picked option’s value to the panel', async () => {
  const props: SelectFieldProps = {
    ariaLabel: 'Face',
    onChange: vi.fn(),
    options: [
      { label: 'ABC', value: '' },
      { label: 'ABD', value: 'abd' },
    ],
    value: '',
  };
  const root = createRoot(host);
  await act(async () =>
    root.render(<SelectField {...props} latest={{ current: props }} />)
  );
  expect(
    [...host.querySelectorAll('[data-item]')].map((p) => p.textContent)
  ).toEqual(['ABC', 'ABD']);
  await act(async () => pick.current('1'));
  expect(props.onChange).toHaveBeenCalledWith('abd');
  act(() => root.unmount());
});

it('passes typed text through and shows the range once the field is left', async () => {
  const props: NumberFieldProps = {
    ariaLabel: 'Height',
    max: 40,
    min: 0,
    onInput: vi.fn(),
    value: '',
  };
  const root = createRoot(host);
  await act(async () =>
    root.render(<NumberField {...props} latest={{ current: props }} />)
  );
  const input = host.querySelector('input') as HTMLInputElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      window.HTMLInputElement.prototype,
      'value'
    )?.set?.call(input, '45');
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
  expect(props.onInput).toHaveBeenLastCalledWith('45');
  await act(async () => {
    input.dispatchEvent(new window.Event('focusout', { bubbles: true }));
  });
  expect(host.querySelector('[role="alert"]')?.textContent).toBe(
    m.drawing_board_number_range({ max: '40', min: '0' })
  );
  expect(input.getAttribute('aria-invalid')).toBe('true');
  act(() => root.unmount());
});
