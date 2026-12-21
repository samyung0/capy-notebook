import { parseHTML } from 'linkedom';
import { expect, it, vi } from 'vitest';
import { getLocale, m } from '@/i18n';

getLocale();
const { document, window } = parseHTML(
  '<!doctype html><html><body></body></html>'
);
Object.assign(globalThis, { document, IS_REACT_ACT_ENVIRONMENT: true, window });
// React listens for input events only where the document has the handler.
Object.assign(document, { oninput: null });
// This DOM has no layout for Radix's select and popover.
vi.mock('@/components/ui/Select', () => ({
  Select: () => null,
  SelectContent: () => null,
  SelectItem: () => null,
  SelectTrigger: () => null,
  SelectValue: () => null,
}));
vi.mock('@/components/ui/ToolbarButton', () => ({ ToolbarButton: () => null }));
vi.mock('@/components/ui/Popover', () => ({
  Popover: () => null,
  PopoverContent: () => null,
  PopoverTrigger: () => null,
}));

const { act, useState } = await import('react');
const { createRoot } = await import('react-dom/client');
const { CalculatedFields } = await import('./CalculatedFields');
// After the DOM: react-dom reads it when first loaded.
const { blankQuestion } = await import('@/features/questions/types');
const { calculate, garden } = await import('./calculation');

const host = document.createElement('div');
document.body.append(host);
const field = (label: string, row: number) => {
  const found = host.querySelectorAll(`input[aria-label="${label}"]`)[row];
  if (!found) throw new Error(`Missing ${label} ${row}`);
  return found;
};
const type = (label: string, row: number, text: string) =>
  act(async () => {
    const input = field(label, row);
    // linkedom gives an input without a type none; React handles a change
    // only on a text input.
    input.setAttribute('type', 'text');
    Object.getOwnPropertyDescriptor(
      window.HTMLInputElement.prototype,
      'value'
    )?.set?.call(input, text);
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
    // The resolver's check, then the re-check, settle.
    await new Promise((done) => setTimeout(done, 20));
  });
const shown = () => host.textContent ?? '';
// The editor's question, which the form's writes replace.
function Editor() {
  const [question, setQuestion] = useState(() =>
    calculate(garden()).apply(blankQuestion())
  );
  return (
    <CalculatedFields
      head={null}
      question={question}
      raw={question.parts[0].calculation ?? ''}
      renderText={() => null}
      write={(next) => {
        setQuestion(next);
        return true;
      }}
    />
  );
}

// Epo 2026-12-21 ("Editor messages"): a field's error re-checks when another
// field fixes it, not only when it is typed in itself.
it('clears an error another field fixed', async () => {
  const root = createRoot(host);
  await act(async () => root.render(<Editor />));
  // w runs 6 to 12: To below From is the range's error, on To.
  await type(m.calc_to(), 0, '2');
  expect(field(m.calc_to(), 0).getAttribute('aria-invalid')).toBe('true');
  expect(shown()).toContain(m.calc_range_error());
  await type(m.calc_from(), 0, '1');
  expect(shown()).not.toContain(m.calc_range_error());
  expect(field(m.calc_to(), 0).getAttribute('aria-invalid')).toBe('false');
  // h named w repeats a name; renaming the first w fixes the second.
  await type(m.calc_name(), 1, 'w');
  expect(shown()).toContain(m.calc_name_taken());
  await type(m.calc_name(), 0, 'z');
  expect(shown()).not.toContain(m.calc_name_taken());
  await act(async () => root.unmount());
});

// Epo 2026-12-21 ("Cross-field form errors"): an error another field causes
// marks every field it names, though only one was typed in.
it('marks every field a cross-field error names', async () => {
  const root = createRoot(host);
  await act(async () => root.render(<Editor />));
  const invalid = (label: string, row: number) =>
    field(label, row).getAttribute('aria-invalid');
  // w runs 6 to 12: From 13 empties the range, which names From and To.
  await type(m.calc_from(), 0, '13');
  expect([invalid(m.calc_from(), 0), invalid(m.calc_to(), 0)]).toEqual([
    'true',
    'true',
  ]);
  expect(shown()).toContain(m.calc_range_error());
  // Naming w h takes the second row's name, which is marked.
  await type(m.calc_name(), 0, 'h');
  expect(invalid(m.calc_name(), 1)).toBe('true');
  expect(shown()).toContain(m.calc_name_taken());
  await act(async () => root.unmount());
});
