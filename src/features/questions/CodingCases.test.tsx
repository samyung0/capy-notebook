import { parseHTML } from 'linkedom';
import { act, useState } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { getLocale, m } from '@/i18n';
import { PREF_KEYS } from '@/lib/localPrefs';
import { CODING_TEXT_MAX } from './types';

getLocale();
const { document, window } = parseHTML(
  '<!doctype html><html><body></body></html>'
);
Object.assign(globalThis, {
  document,
  HTMLElement: window.HTMLElement,
  IS_REACT_ACT_ENVIRONMENT: true,
  window,
});
Object.assign(document, { oninput: null });
const { createRoot } = await import('react-dom/client');
const { CodingCases } = await import('./CodingCases');
const host = document.createElement('div');
document.body.append(host);
const original = {
  hidden: [{ expected: 'private', input: 'secret' }],
  samples: Array.from({ length: 6 }, (_, i) => ({
    expected: '',
    input: String(i + 1),
  })),
};
const changed = vi.fn();
function Editor({ initial = original }: { initial?: typeof original }) {
  const [cases, setCases] = useState(initial);
  return (
    <CodingCases
      {...cases}
      onChange={(next) => {
        setCases(next);
        changed(next);
      }}
    />
  );
}
let root: ReturnType<typeof createRoot>;
const mount = async (initial = original) => {
  root = createRoot(host);
  await act(async () => root.render(<Editor initial={initial} />));
};
afterEach(() => {
  act(() => root.unmount());
  changed.mockClear();
  vi.unstubAllGlobals();
});
const button = (label: string) => {
  const found = [...host.querySelectorAll('button')].find(
    (item) =>
      item.getAttribute('aria-label') === label || item.textContent === label
  );
  if (!found) throw new Error(`Missing button ${label}`);
  return found;
};
const click = (label: string) => act(async () => button(label).click());
const edit = (text: string) =>
  act(async () => {
    const field = host.querySelector('textarea');
    if (!field) throw new Error('Missing case editor');
    Object.getOwnPropertyDescriptor(
      window.HTMLTextAreaElement.prototype,
      'value'
    )?.set?.call(field, text);
    field.dispatchEvent(new window.Event('input', { bubbles: true }));
  });

it('jumps directly to a case page and marks the current page', async () => {
  await mount();
  await click(m.table_page_number({ page: 2 }));
  expect(
    button(m.table_page_number({ page: 2 })).getAttribute('aria-current')
  ).toBe('page');
  expect(host.querySelector('tbody th')?.textContent).toBe('6');
  await click(m.action_previous());
  expect(host.querySelector('tbody th')?.textContent).toBe('1');
});

it('pages by case number and bounds each cell in Unicode code points', async () => {
  await mount();
  await click(m.action_next());
  expect(host.querySelector('tbody th')?.textContent).toBe('6');
  const input = '🦫'.repeat(CODING_TEXT_MAX);
  await edit(input);
  await edit(input + 'x');
  expect(changed).toHaveBeenCalledTimes(1);
  expect(changed.mock.calls[0][0].samples[5].input).toBe(input);
  await click(
    m.question_ui_remove_item({ label: m.question_coding_samples(), number: 6 })
  );
  expect(host.querySelector('tbody th')?.textContent).toBe('1');
});

// A merge may take a cell past its cap (twice at most, Epo 2026-11-22).
it('still takes an edit that shortens a cell a merge took past its cap', async () => {
  const long = 'x'.repeat(CODING_TEXT_MAX + 5);
  await mount({ ...original, samples: [{ expected: '', input: long }] });
  await edit(long + 'y');
  expect(changed).not.toHaveBeenCalled();
  await edit(long.slice(1));
  expect(changed.mock.calls[0][0].samples[0].input).toBe(long.slice(1));
});

it('keeps invalid JSON through collapse, then applies only the selected tests with whitespace intact', async () => {
  await mount();
  await click('JSON');
  const bad = '[{"input": 1, "expected": ""}]';
  await edit(bad);
  await click(m.action_apply());
  expect(changed).not.toHaveBeenCalled();
  expect(host.querySelector('[role="alert"]')?.textContent).toContain(
    m.question_coding_json_row({ max: CODING_TEXT_MAX, number: 1 })
  );
  expect(button(m.question_ui_table()).disabled).toBe(true);
  const toggle = host.querySelector<HTMLButtonElement>('button[aria-expanded]');
  await act(async () => toggle?.click());
  await act(async () => toggle?.click());
  expect(host.querySelector('textarea')?.value).toBe(bad);
  const samples = [{ expected: '', input: '  a\r\nb\t' }];
  await edit(JSON.stringify(samples));
  await click(m.action_apply());
  expect(changed).toHaveBeenCalledWith({ hidden: original.hidden, samples });
});

it('remembers only the view and cancels edits to the hidden cases', async () => {
  const storage = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
  });
  await mount();
  await click(`${m.question_coding_hidden()} · 1`);
  await click('JSON');
  await edit('[');
  await click(m.action_apply());
  expect(host.querySelector('[role="alert"]')?.textContent).toBe(
    m.question_coding_json_invalid()
  );
  await click(m.action_cancel());
  expect(JSON.parse(host.querySelector('textarea')?.value ?? '')).toEqual(
    original.hidden
  );
  expect(changed).not.toHaveBeenCalled();
  expect([...storage]).toEqual([[PREF_KEYS.codingCasesView, '"json"']]);
  act(() => root.unmount());
  await mount();
  expect(JSON.parse(host.querySelector('textarea')?.value ?? '')).toEqual(
    original.samples
  );
});
