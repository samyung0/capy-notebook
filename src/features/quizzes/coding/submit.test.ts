import { expect, it, vi } from 'vitest';
import { runCode } from './run';
import { codingOutputs, withCodingOutputs } from './submit';

vi.mock('./run', () => ({ runCode: vi.fn() }));

it('checks mixed answers with one input request and keeps the draft free of outputs', async () => {
  const source =
    'class Solution { public static String solve(String s) { return s; } }';
  const draft = { a: { source }, b: 'text', c: { source: '  ' } };
  const load = vi.fn(async () => ({
    parts: { a: { inputs: ['1', '2', '3'], language: 'java' as const } },
  }));
  vi.mocked(runCode).mockResolvedValue([
    { output: '1' },
    { error: 'exception', output: null },
    { output: '' },
  ]);
  expect(await withCodingOutputs(draft, load)).toEqual({
    ...draft,
    a: { outputs: ['1', null, ''], source },
  });
  expect(load).toHaveBeenCalledTimes(1);
  expect(runCode).toHaveBeenCalledWith(
    expect.objectContaining({ language: 'java' }),
    source,
    ['1', '2', '3']
  );
  expect(draft.a).toEqual({ source });
});

it('leaves a blank program and other question types alone', async () => {
  const answers = { code: { source: ' ' }, option: [1] };
  const load = vi.fn();
  expect(await withCodingOutputs(answers, load)).toBe(answers);
  expect(load).not.toHaveBeenCalled();
});

it("runs a submitted attempt's waiting parts and leaves out one whose runner fails", async () => {
  const answers = { a: { source: 'py' }, b: { source: 'java' }, c: 'text' };
  const load = async () => ({
    parts: {
      a: {
        inputs: ['1', '2'],
        language: 'python' as const,
        program: true as const,
      },
      b: { inputs: ['3'], language: 'java' as const },
    },
  });
  vi.mocked(runCode).mockImplementation(async ({ language }) => {
    if (language === 'java') throw new Error('Java runner unavailable');
    return [{ output: 'x' }, { error: 'timeout', output: null }];
  });
  expect(await codingOutputs(answers, load)).toEqual({ a: ['x', null] });
  expect(runCode).toHaveBeenCalledWith(
    expect.objectContaining({ language: 'python', program: true }),
    'py',
    ['1', '2']
  );
});
