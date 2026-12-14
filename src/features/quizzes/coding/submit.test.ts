import { expect, it, vi } from 'vitest';
import { runCode } from './run';
import { withCodingOutputs } from './submit';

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
  expect(runCode).toHaveBeenCalledWith('java', source, ['1', '2', '3']);
  expect(draft.a).toEqual({ source });
});

it('leaves a blank program and other question types alone', async () => {
  const answers = { code: { source: ' ' }, option: [1] };
  const load = vi.fn();
  expect(await withCodingOutputs(answers, load)).toBe(answers);
  expect(load).not.toHaveBeenCalled();
});
