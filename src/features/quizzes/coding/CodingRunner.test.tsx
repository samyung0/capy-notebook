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
    expect.objectContaining({ language: 'javascript' }),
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

it('shows staff each hidden test with the reported output, and a member only which passed', async () => {
  const prompt = {
    language: 'javascript' as const,
    samples: [{ expected: '1', input: '1' }],
    starter: '',
    type: 'coding' as const,
  };
  const value = { outputs: ['4', null, '9'], source: 'function solve() {}' };
  const host = document.createElement('div');
  const root = createRoot(host);
  const render = (hidden?: { expected: string; input: string }[]) =>
    act(async () =>
      root.render(
        <CodingRunner
          disabled
          items={[true, false, true]}
          onChange={vi.fn()}
          prompt={hidden ? { ...prompt, hidden } : prompt}
          review
          value={value}
        />
      )
    );
  await render([
    { expected: '4', input: '2' },
    { expected: '6', input: 'x' },
    { expected: '9', input: '3' },
  ]);
  const list = () =>
    host.querySelector(`[aria-label="${m.question_coding_hidden()}"]`);
  expect(list()?.parentElement?.textContent).toContain(
    m.coding_samples_passed({ count: 2, total: 3 })
  );
  // The first failed test is open: its case, and no output as it failed to run.
  const texts = () =>
    [...host.querySelectorAll('dl')].at(-1)?.textContent ?? '';
  expect(texts()).toBe(
    [
      m.question_coding_input(),
      '"x"',
      m.question_coding_expected(),
      '"6"',
      m.coding_output(),
      m.coding_error(),
    ].join('')
  );
  await act(async () => list()?.querySelectorAll('button')[2].click());
  expect(texts()).toContain(m.coding_output() + '"9"');

  await render();
  expect(
    [...(list()?.querySelectorAll('button') ?? [])].map((btn) => [
      btn.getAttribute('aria-label'),
      btn.disabled,
    ])
  ).toEqual([
    [m.question_coding_test({ number: 1 }) + ', ' + m.coding_pass(), true],
    [m.question_coding_test({ number: 2 }) + ', ' + m.coding_fail(), true],
    [m.question_coding_test({ number: 3 }) + ', ' + m.coding_pass(), true],
  ]);
  expect(host.querySelectorAll('dl')).toHaveLength(1);
  act(() => root.unmount());
});

it("passes a program's sample on what it printed, line ends aside", async () => {
  const host = document.createElement('div');
  const root = createRoot(host);
  await act(async () =>
    root.render(
      <CodingRunner
        disabled={false}
        onChange={vi.fn()}
        prompt={{
          language: 'java',
          program: true,
          samples: [
            { expected: '63', input: '3\n10 20 33' },
            { expected: '7', input: '1\n7' },
          ],
          starter: 'public class Main {}',
          type: 'coding',
        }}
        review={false}
      />
    )
  );
  expect(host.textContent).toContain(m.coding_program_java_hint());
  expect(host.textContent).toContain('System.err.println()');
  vi.mocked(runCode).mockResolvedValue([
    { console: 'read 3', output: '63 \r\n\n' },
    { output: ' 7\n' },
  ]);
  await act(async () => host.querySelector('button')?.click());
  expect(runCode).toHaveBeenLastCalledWith(
    expect.objectContaining({ language: 'java', program: true }),
    'public class Main {}',
    ['3\n10 20 33', '1\n7'],
    expect.any(AbortSignal),
    true
  );
  expect(host.textContent).toContain(
    m.coding_samples_passed({ count: 1, total: 2 })
  );
  // The failed one opens, with the output as printed.
  expect(
    [...host.querySelectorAll('dd')].map((item) => item.textContent)
  ).toEqual(['"1\\n7"', '"7"', '" 7\\n"']);
  act(() => root.unmount());
});

it('renders an answerable part on the server as a skeleton sized by its starter, not a client-render boundary', async () => {
  const { renderToString } = await import('react-dom/server');
  const html = renderToString(
    <CodingRunner
      disabled={false}
      onChange={vi.fn()}
      prompt={{
        language: 'python',
        samples: [{ expected: '1', input: '1' }],
        starter: 'def solve(s):\n    return s',
        type: 'coding',
      }}
      review={false}
    />
  );
  const { document: page } = parseHTML(html);
  expect(page.querySelector('.animate-pulse pre.invisible')?.textContent).toBe(
    'def solve(s):\n    return s'
  );
  expect(html).not.toContain('<!--$!-->');
});
