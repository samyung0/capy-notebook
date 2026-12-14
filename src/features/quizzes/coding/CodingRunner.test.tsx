import { parseHTML } from 'linkedom';
import { act } from 'react';
import { expect, it, vi } from 'vitest';
import { getLocale, m } from '@/i18n';
import { runCode } from './run';

vi.mock('./run', () => ({ runCode: vi.fn() }));
vi.mock('./SourceEditor', () => ({ default: () => null }));

getLocale();
const { document, window } = parseHTML(
  '<!doctype html><html><body></body></html>'
);
Object.assign(globalThis, { document, IS_REACT_ACT_ENVIRONMENT: true, window });
const { createRoot } = await import('react-dom/client');
const { CodingRunner } = await import('./CodingRunner');

it('opens the first failed sample and shows the selected console for a full set of tests', async () => {
  const samples = Array.from({ length: 20 }, (_, i) => ({
    expected: String(i),
    input: String(i),
  }));
  vi.mocked(runCode).mockResolvedValue(
    samples.map(({ input }, i) => ({
      console: 'log ' + input,
      output: i < 13 ? input : 'wrong',
    }))
  );
  const host = document.createElement('div');
  const root = createRoot(host);
  await act(async () =>
    root.render(
      <CodingRunner
        disabled={false}
        onChange={vi.fn()}
        prompt={{
          language: 'javascript',
          samples,
          starter: 'function solve(s) {return s}',
          type: 'coding',
        }}
        review={false}
      />
    )
  );
  const run = [...host.querySelectorAll('button')].find(
    (btn) => btn.textContent === m.coding_run()
  );
  await act(async () => run?.click());
  expect(runCode).toHaveBeenCalledWith(
    'javascript',
    'function solve(s) {return s}',
    samples.map((c) => c.input),
    expect.any(AbortSignal),
    true
  );
  expect(host.textContent).toContain(
    m.coding_samples_passed({ count: 13, total: 20 })
  );
  expect(host.querySelector('button[aria-pressed=true]')?.textContent).toBe(
    '14'
  );
  expect(host.querySelector('dl pre')?.textContent).toBe('log 13');
  await act(async () =>
    host.querySelectorAll<HTMLButtonElement>('button[aria-pressed]')[19].click()
  );
  expect(host.querySelector('dl pre')?.textContent).toBe('log 19');
  act(() => root.unmount());
});

it('displays an invalid return as-is and a compile error once without grading samples', async () => {
  const host = document.createElement('div');
  const root = createRoot(host);
  const test = { expected: 'NaN', input: '2 3' };
  await act(async () =>
    root.render(
      <CodingRunner
        disabled={false}
        onChange={vi.fn()}
        prompt={{
          language: 'typescript',
          samples: [test, test],
          starter: 'function solve(s: string) {return NaN}',
          type: 'coding',
        }}
        review={false}
      />
    )
  );
  const run = host.querySelector('button');
  const invalid = { detail: 'NaN', error: 'invalid' as const, output: null };
  vi.mocked(runCode).mockResolvedValue([invalid, invalid]);
  await act(async () => run?.click());
  expect(
    [...host.querySelectorAll('dd')].map((item) => item.textContent)
  ).toEqual(['"2 3"', '"NaN"', 'NaN']);
  const error = {
    detail: 'solution.ts:1:12 Type error',
    error: 'compile' as const,
    output: null,
  };
  vi.mocked(runCode).mockResolvedValue([error, error]);
  await act(async () => run?.click());
  expect(host.querySelector('[role="alert"]')?.textContent).toBe(error.detail);
  expect(host.querySelector('dl')?.querySelectorAll('dd')).toHaveLength(2);
  act(() => root.unmount());
});
