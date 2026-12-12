import { afterEach, expect, it, vi } from 'vitest';
import { currentNoteFont, defaultNoteFont, setNoteFont } from './noteFont';

afterEach(() => vi.unstubAllGlobals());

it('defaults capy notes to Google Sans Flex and persists explicit overrides', () => {
  expect(defaultNoteFont('capy')).toBe('gsf');
  expect(defaultNoteFont('notion')).toBe('system');

  const values = new Map<string, string>();
  const dataset: Record<string, string> = {};
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
  });
  vi.stubGlobal('document', { documentElement: { dataset } });

  expect(currentNoteFont('capy')).toBe('gsf');
  expect(currentNoteFont('notion')).toBe('system');

  setNoteFont('fustat');
  expect(values.get('capy.noteFont')).toBe('fustat');
  expect(dataset.noteFont).toBe('fustat');
  expect(currentNoteFont('capy')).toBe('fustat');

  setNoteFont('gsf');
  expect(values.get('capy.noteFont')).toBe('gsf');
  expect(dataset.noteFont).toBe('gsf');
  expect(currentNoteFont('notion')).toBe('gsf');
});
