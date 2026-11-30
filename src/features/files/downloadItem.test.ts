import { QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useSourceTransfers } from '@/features/workspace/sourceTransfers';

const saved = vi.hoisted(() => [] as { blob: Blob; name: string }[]);
vi.mock('@/features/notes/documentAdapters', () => ({
  downloadEditorFile: (blob: Blob, name: string) => saved.push({ blob, name }),
  exportNoteValue: vi.fn(),
}));
vi.mock('@/lib/sourceCache', () => ({
  cacheSource: async () => {},
  readCachedSource: async () => null,
}));
vi.mock('./sourceProvider', () => ({ warmSourceSocket: vi.fn() }));

const { api } = await import('@/api/client');
const { downloadFile } = await import('./downloadItem');
const { prefetchSourceOpen, takeSourceOpen } = await import('./sourceOpen');

const get = vi.spyOn(api, 'get');

beforeEach(() => {
  get.mockResolvedValue({ url: 'https://bucket.test/file' });
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(new TextEncoder().encode('stored')))
  );
});
afterEach(() => {
  saved.length = 0;
  get.mockReset();
  vi.unstubAllGlobals();
});

describe('Download', () => {
  // Epo 2026-11-30: an Office or text file downloads its own bytes, as its
  // view shows them, with no saved edits merged in.
  it("saves an Office or text file's own bytes from its link", async () => {
    for (const file of [
      { id: 'f_1', kind: 'doc', name: 'plan.docx', workspaceId: 'ws_1' },
      { id: 'f_2', kind: 'md', name: 'notes.md', workspaceId: '' },
    ] as const) {
      await downloadFile(file, new QueryClient());
      expect(get).toHaveBeenLastCalledWith(
        `/files/${file.id}/links`,
        expect.anything()
      );
    }
    expect(saved.map(({ name }) => name)).toEqual(['plan.docx', 'notes.md']);
    expect(await saved[0]?.blob.text()).toBe('stored');
    expect(await saved[1]?.blob.text()).toBe('stored');
    expect(useSourceTransfers.getState().transfers).toEqual([]);
  });

  // Q818 A: Download reads its own link, never the open the route started,
  // which stays for the view.
  it("leaves the route's open to the view", async () => {
    prefetchSourceOpen('f_6', false);
    await downloadFile(
      { id: 'f_6', kind: 'doc', name: 'plan.docx', workspaceId: 'ws_1' },
      new QueryClient()
    );
    expect(get).toHaveBeenCalledTimes(2);
    await (await takeSourceOpen('f_6', 'view')).base;
    expect(get).toHaveBeenCalledTimes(2);
  });
});
