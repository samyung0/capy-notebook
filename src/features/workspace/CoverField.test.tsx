import { parseHTML } from 'linkedom';
import { type ReactNode, useState } from 'react';
import { afterAll, expect, it, vi } from 'vitest';
import type { CoverConfig } from '@/api/types';
import { getLocale, m } from '@/i18n';

// The locale resolves before a window exists, then linkedom's document goes
// in before react-dom/client loads.
getLocale();
const { document, window } = parseHTML(
  '<!doctype html><html><body><div id="root"></div></body></html>'
);
Object.assign(globalThis, { document, IS_REACT_ACT_ENVIRONMENT: true, window });

// Local links as the browser keeps them: a revoked one no longer loads.
const revoked = new Set<string>();
const createLink = vi
  .spyOn(URL, 'createObjectURL')
  .mockReturnValue('blob:picked');
const revokeLink = vi
  .spyOn(URL, 'revokeObjectURL')
  .mockImplementation((link) => void revoked.add(link));
class FakeImage {
  naturalWidth = 1600;
  naturalHeight = 1000;
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  #src = '';
  get src() {
    return this.#src;
  }
  set src(link: string) {
    this.#src = link;
    queueMicrotask(() =>
      revoked.has(link) ? this.onerror?.() : this.onload?.()
    );
  }
  decode() {
    return revoked.has(this.#src)
      ? Promise.reject(new Error('revoked'))
      : Promise.resolve();
  }
}
Object.assign(globalThis, { Image: FakeImage });
// The picked image's average colour; linkedom's canvas draws no fake image.
const createElement = document.createElement.bind(document);
vi.spyOn(document, 'createElement').mockImplementation(((name: string) =>
  name === 'canvas'
    ? {
        getContext: () => ({
          drawImage: () => {},
          getImageData: () => ({ data: [20, 112, 138, 255] }),
        }),
      }
    : createElement(name)) as typeof document.createElement);
afterAll(() => {
  createLink.mockRestore();
  revokeLink.mockRestore();
});

const upload = vi.hoisted(() => vi.fn(() => Promise.resolve('asset_new')));
vi.mock('@/api/covers', () => ({
  fitCoverImage: (file: File) => Promise.resolve(file),
  uploadCoverImage: upload,
}));
const toast = vi.hoisted(() => vi.fn());
vi.mock('@/components/ui/userToast', () => ({ userToast: toast }));
vi.mock('@/features/files/fileDrop', () => ({
  useFileDrop: () => ({ dropHandlers: {}, over: false }),
}));
vi.mock('@/components/ui/Tabs', () => ({
  Tabs: ({
    onChange,
    tabs,
  }: {
    onChange: (value: string) => void;
    tabs: { label: string; value: string }[];
  }) =>
    tabs.map((tab) => (
      <button
        key={tab.value}
        onClick={() => onChange(tab.value)}
        role="tab"
        type="button"
      >
        {tab.label}
      </button>
    )),
}));
vi.mock('@/components/ui/Dialog', () => ({
  Dialog: ({ children, open }: { children: ReactNode; open: boolean }) =>
    open && children,
  DialogCancel: () => null,
  DialogContent: ({ children }: { children: ReactNode }) => (
    <div data-picker>{children}</div>
  ),
  DialogFooter: ({ children }: { children: ReactNode }) => children,
  DialogTitle: ({ children }: { children: ReactNode }) => <h2>{children}</h2>,
  useIsPhone: () => false,
}));

const { act } = await import('react');
const { createRoot } = await import('react-dom/client');
const { CoverField } = await import('./CoverField');
const { uploadCoverImage } = await import('@/api/covers');

function Harness() {
  const [value, setValue] = useState<CoverConfig | null>(null);
  return (
    <CoverField
      name="Biology 101"
      onChange={setValue}
      ownerId="ws_bio"
      preview={() => null}
      upload={(file) =>
        uploadCoverImage({ id: 'ws_bio', kind: 'workspace' }, file)
      }
      value={value}
    />
  );
}

const settle = () =>
  act(async () => {
    for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
  });
const click = async (element: Element | null | undefined) => {
  await act(async () => {
    element?.dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await settle();
};
const button = (text: string) =>
  [...document.querySelectorAll('button')].find(
    (element) => element.textContent?.trim() === text
  );
/** The Upload tab's image in its crop frame. */
const framed = () =>
  document
    .querySelector('[data-picker] img[draggable=false]')
    ?.getAttribute('src');

// Use cover saves with the form later, so the field shows the picked image by
// its local link until then: reopening Change cover shows it again in its
// frame, and the link goes only once the form closes.
it('shows the picked image again when Change cover reopens', async () => {
  const root = createRoot(document.getElementById('root') as never);
  await act(async () => root.render(<Harness />));
  await click(button(m.cover_change()));
  await click(button(m.cover_tab_upload()));
  const input = document.querySelector('input[type=file]') as HTMLInputElement;
  Object.defineProperty(input, 'files', {
    value: [new File(['x'], 'cells.jpg', { type: 'image/jpeg' })],
  });
  await act(async () => {
    input.dispatchEvent(new window.Event('change', { bubbles: true }));
  });
  await settle();
  expect(framed()).toBe('blob:picked');

  await click(button(m.cover_use()));
  expect(upload).toHaveBeenCalledTimes(1);
  expect(document.querySelector('[data-picker]')).toBeNull();
  expect(document.querySelector('img')?.getAttribute('src')).toBe(
    'blob:picked'
  );

  await click(button(m.cover_change()));
  expect(framed()).toBe('blob:picked');
  expect(revoked.has('blob:picked')).toBe(false);
  expect(toast).not.toHaveBeenCalled();

  act(() => root.unmount());
  expect(revoked.has('blob:picked')).toBe(true);
});

it.each([
  { color: '#7866cf', pattern: 'hexagons', style: 'geo' },
  { color: '#7866cf', pattern: undefined, style: 'type' },
  { color: '#7866cf', kind: 'math', pattern: undefined, style: 'doodles' },
  { color: '#2a78d6', pattern: 'graphPaper', style: 'hero' },
] as const)(
  'keeps a saved $style until an abstract replacement is chosen',
  async (saved) => {
    const root = createRoot(document.getElementById('root') as never);
    const change = vi.fn();
    await act(async () =>
      root.render(
        <CoverField
          name="Biology"
          onChange={change}
          ownerId="ws_bio"
          preview={(cover) => <span data-current>{cover?.pattern}</span>}
          value={saved}
        />
      )
    );
    await click(button(m.cover_change()));
    expect(document.querySelector('[data-current]')?.textContent).toBe(
      saved.pattern ?? ''
    );
    const pick = (label: string) =>
      click(
        document.querySelector(`[data-picker] button[aria-label="${label}"]`)
      );
    await pick(m.cover_style_abstract());
    await pick(m.cover_fan());
    await pick(m.cover_color_green());
    await click(button(m.cover_shuffle()));
    await click(button(m.cover_use()));
    expect(change).toHaveBeenCalledWith({
      color: '#1b9e6f',
      pattern: 'fan',
      seed: expect.any(String),
      style: 'abstract',
    });
    act(() => root.unmount());
  }
);
