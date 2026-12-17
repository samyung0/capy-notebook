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

/** A fresh startup module for `href` in a page that moves frames atomically;
 * returns the frames it put in the page. */
async function startupAt(href: string) {
  vi.resetModules();
  const frames: { src: string; remove: () => void }[] = [];
  const location = new URL(href);
  vi.stubGlobal('location', location);
  vi.stubGlobal(
    'window',
    Object.assign(Object.create(globalThis), {
      addEventListener: vi.fn(),
      location,
      removeEventListener: vi.fn(),
    })
  );
  vi.stubGlobal('document', {
    body: {
      append: (frame: (typeof frames)[number]) => frames.push(frame),
      moveBefore: vi.fn(),
    },
    createElement: () => {
      const frame = {
        remove: () => frames.splice(frames.indexOf(frame), 1),
        setAttribute: vi.fn(),
        src: '',
      };
      return frame;
    },
  });
  const module = await import('./officeStartup');
  module.startOfficeEntry();
  return { frames, ...module };
}

const modeOf = (frame?: { src: string }) =>
  frame && new URL(frame.src).searchParams.get('mode');

it('starts View at once, and Edit only once the person may edit', async () => {
  const view = await startupAt('https://app.test/files/f?mode=view');
  view.prepareOfficeFrame('f', 'docx');
  expect(modeOf(view.frames[0])).toBe('view');
  // Anyone who may not edit is shown View (Trash, frozen, files view-only).
  for (const [canEdit, mode] of [
    [undefined, undefined],
    [false, 'view'],
    [true, 'edit'],
  ] as const) {
    const edit = await startupAt('https://app.test/files/f?mode=edit');
    edit.prepareOfficeFrame('f', 'docx', canEdit);
    expect(modeOf(edit.frames[0])).toBe(mode);
  }
});

it('starts no frame once a viewer has mounted without one', async () => {
  const startup = await startupAt('https://app.test/workspaces/w?file=f');
  const slot = { isConnected: true } as unknown as HTMLElement;
  expect(startup.adoptOfficeFrame('f', 'about:blank', slot)).toBeUndefined();
  startup.prepareOfficeFrame('f', 'docx');
  expect(startup.frames).toHaveLength(0);
});
