import { parseHTML } from 'linkedom';
import { act, type ReactNode } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { getLocale, m } from '@/i18n';
import CopyCanvasDialog from './CopyCanvasDialog';

vi.mock('@tanstack/react-query', () => ({
  useInfiniteQuery: () => ({
    data: { pages: [{ items: [{ id: 'source', title: 'Axes' }] }] },
  }),
}));
vi.mock('@/api/canvas', () => ({
  canvasSnapshot: async () => ({ state: 'saved' }),
  copyCanvasesQuery: () => ({}),
}));
vi.mock('@/components/ui/Dialog', () => ({
  SimpleDialog: ({
    action,
    children,
    onClose,
  }: {
    action: ReactNode;
    children: ReactNode;
    onClose: () => void;
  }) => (
    <>
      <button onClick={onClose} type="button">
        Close
      </button>
      {children}
      {action}
    </>
  ),
}));
vi.mock('@/components/ui/Button', () => ({ Button: 'button' }));
vi.mock('@/components/ui/feedback', () => ({ Spinner: () => null }));
vi.mock('@/lib/errors', () => ({ errorCopy: () => 'failed' }));
const load = vi.hoisted(() => vi.fn());
const fit = vi.hoisted(() => vi.fn());
vi.mock('@/features/materials/assetLoader', () => ({ loadAsset: load }));
vi.mock('@/lib/fitImageOffThread', () => ({ fitImageOffThread: fit }));

afterEach(() => vi.unstubAllGlobals());

it.each(['close', 'replace'])(
  'discards a late picture when the teacher chooses to %s the picker',
  async (how) => {
    getLocale();
    const { document, window } = parseHTML(
      '<html><body><main></main></body></html>'
    );
    vi.stubGlobal('document', document);
    vi.stubGlobal('window', window);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const { createRoot } = await import('react-dom/client');
    const host = document.querySelector('main')!;
    const root = createRoot(host);
    let finish!: () => void;
    const delayed = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const image = {
      blob: new Blob(['image']),
      materialId: 'source',
      purpose: 'image',
    };
    load
      .mockReset()
      .mockResolvedValue(image)
      .mockReturnValueOnce(delayed.then(() => image));
    fit.mockReset().mockResolvedValue(image.blob);
    const add = vi.fn();
    const prepare = async () => ({
      count: 1,
      images: new Map([['asset', 'copy']]),
      omitted: new Map<string, number>(),
      trial: vi.fn(),
    });
    const picker = (key: string) => (
      <CopyCanvasDialog
        key={key}
        onAdd={add}
        onClose={() => root.render(null)}
        prepare={prepare}
        sample={false}
      />
    );
    const click = (text: string) =>
      act(async () => {
        const button = [...host.querySelectorAll('button')].find(
          (b) => b.textContent === text
        );
        if (!button) throw new Error(text);
        button.click();
      });
    try {
      await act(async () => root.render(picker('first')));
      await click('Axes');
      await click(m.canvas_copy_action());
      expect(load).toHaveBeenCalledOnce();
      if (how === 'close') await click('Close');
      await act(async () => root.render(picker('second')));
      // Leaving the picker aborts the download under way.
      expect(load.mock.calls[0][1].signal.aborted).toBe(true);
      await click('Axes');
      await act(async () => finish());
      expect(add).not.toHaveBeenCalled();
      await click(m.canvas_copy_action());
      expect(add).toHaveBeenCalledOnce();
      // The fit takes the same signal, so it stops with the download.
      const { signal } = load.mock.calls[1][1];
      expect(fit.mock.calls[0][2].signal).toBe(signal);
      expect(signal.aborted).toBe(false);
    } finally {
      await act(async () => root.unmount());
    }
  }
);
