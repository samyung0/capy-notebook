import { afterEach, expect, it, vi } from 'vitest';
import { currentNoteFont, setNoteFont } from './noteFont';

afterEach(() => vi.unstubAllGlobals());

it('uses Google Sans Flex Soft unless the reader chooses another font', () => {
  const values = new Map<string, string>();
  const dataset: Record<string, string> = {};
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
  });
  vi.stubGlobal('document', { documentElement: { dataset } });

  expect(currentNoteFont()).toBe('gsf');

  setNoteFont('fustat');
  expect(values.get('capy.noteFont')).toBe('fustat');
  expect(dataset.noteFont).toBe('fustat');
  expect(currentNoteFont()).toBe('fustat');

  setNoteFont('system');
  expect(currentNoteFont()).toBe('system');

  setNoteFont('gsf');
  expect(values.get('capy.noteFont')).toBe('gsf');
  expect(dataset.noteFont).toBe('gsf');
  expect(currentNoteFont()).toBe('gsf');
});
