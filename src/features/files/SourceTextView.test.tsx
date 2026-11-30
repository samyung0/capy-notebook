import { parseHTML } from 'linkedom';
import { expect, it, vi } from 'vitest';
import type { ViewableFile } from '@/api/types';
import { getLocale } from '@/i18n';

// The locale resolves before a window exists (see ItemsList.test.tsx), then
// linkedom's document goes in before react-dom/client loads.
getLocale();
const { document, window } = parseHTML(
  '<!doctype html><html><body><div id="root"></div></body></html>'
);
Object.assign(globalThis, { document, IS_REACT_ACT_ENVIRONMENT: true, window });

const get = vi.hoisted(() => vi.fn());
vi.mock('@/api/client', () => ({ api: { get } }));
// View mode joins no room: the session stays empty.
vi.mock('./useSourceSession', () => ({
  sourceHeaderStatus: () => null,
  useSizeLimitView: () => false,
  useSourceSession: () => ({ doc: null, paused: false, status: 'idle' }),
}));

const { act } = await import('react');
const { createRoot } = await import('react-dom/client');
const { SourceTextView } = await import('./SourceTextView');

// Epo 2026-11-30: a text file's view shows its own bytes, from the link its
// file view already read, with no source session read.
it("previews a text file's own bytes in view mode, reading nothing more", async () => {
  const previews: (string | undefined)[] = [];
  const root = createRoot(document.getElementById('root') as never);
  await act(async () =>
    root.render(
      <SourceTextView
        canEdit={false}
        file={{ id: 'f_1', name: 'notes.md' } as ViewableFile}
        renderPreview={(url) => {
          previews.push(url);
          return null;
        }}
      />
    )
  );
  root.unmount();
  // No URL of its own: the preview takes the file's link.
  expect(previews.length).toBeGreaterThan(0);
  expect(previews.every((url) => url === undefined)).toBe(true);
  expect(get).not.toHaveBeenCalled();
});
