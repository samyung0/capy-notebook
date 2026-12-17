import { afterEach, expect, it, vi } from 'vitest';
import {
  parseDocumentModeSearch,
  parseWorkspaceOpenSearch,
} from '../materials/openItem';
import { officeLinkHint } from './fileUtils';
import { initialFile } from './officeStartup';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('carries the format on standalone and workspace file links', () => {
  for (const office of ['docx', 'xlsx', 'pptx']) {
    const hint = officeLinkHint({ name: 'Lecture.' + office.toUpperCase() });
    expect(parseDocumentModeSearch(hint)).toEqual({ office });
    expect(
      parseWorkspaceOpenSearch({ ...hint, file: 'f', page: 3 })
    ).toMatchObject({ file: 'f', office, page: 3 });
  }
  expect(officeLinkHint({ name: 'paper.pdf' })).toEqual({});
  expect(parseDocumentModeSearch({ office: 'html' })).toEqual({});
});

it('recognizes the two file routes only', () => {
  const file = (path: string) => initialFile(new URL(path, 'https://app.test'));
  expect(file('/files/a?office=docx')).toBe('a');
  expect(file('/workspaces/w?file=b&office=xlsx')).toBe('b');
  expect(file('/workspaces/w/study?file=b')).toBeUndefined();
});

it('releases canvas downloads after first content, navigation or interrupted startup', async () => {
  for (const action of ['paint', 'leave', 'timeout']) {
    vi.resetModules();
    vi.useFakeTimers();
    vi.stubGlobal('location', new URL('https://app.test/workspaces/w?file=f'));
    vi.stubGlobal('window', globalThis);
    const {
      startOfficeEntry,
      afterOfficeEntry,
      finishOfficeEntry,
      keepOfficeEntry,
    } = await import('./officeStartup');
    const run = vi.fn();
    startOfficeEntry();
    afterOfficeEntry(run);
    keepOfficeEntry('f');
    await Promise.resolve();
    expect(run).toHaveBeenCalledTimes(0);
    if (action === 'paint') finishOfficeEntry('f');
    else if (action === 'leave') keepOfficeEntry('next');
    else vi.advanceTimersByTime(30_000);
    await Promise.resolve();
    expect(run).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  }
});
