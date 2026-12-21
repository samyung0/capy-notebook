import { parseHTML } from 'linkedom';
import { act } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { getLocale, m } from '@/i18n';
import FilmView from './FilmView';

vi.mock('./engine', () => ({ webGpuReady: async () => false }));
vi.mock('@/components/ui/userToast', () => ({ userToast: vi.fn() }));
vi.mock('./FilmPlayer', () => ({}));
vi.mock('./drawnPlayer', () => ({}));
vi.mock('@/features/files/FileStates', () => ({}));

class DrawnFilmWorker extends EventTarget {
  postMessage() {
    this.dispatchEvent(
      new MessageEvent('message', {
        data: { meta: { form: 'drawn' }, type: 'meta' },
      })
    );
  }
  terminate() {}
}

afterEach(() => vi.unstubAllGlobals());

it('shows a saved frame without WebGPU and explains a missing or expired still', async () => {
  getLocale();
  const { document, window } = parseHTML(
    '<html><body><main></main></body></html>'
  );
  vi.stubGlobal('document', document);
  vi.stubGlobal('window', window);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('Worker', DrawnFilmWorker);
  const { createRoot } = await import('react-dom/client');
  const host = document.querySelector('main')!;
  const root = createRoot(host);
  const show = (still?: string) =>
    act(async () =>
      root.render(
        <FilmView
          embedded
          id="film"
          name="Sphere"
          onRetry={vi.fn()}
          still={still}
          url="/file.cmv"
        />
      )
    );
  try {
    await show();
    expect(host.textContent).toBe(m.files_film_webgpu_title());
    await show('/poster.webp');
    const img = host.querySelector('img');
    expect(img?.getAttribute('src')).toBe('/poster.webp');
    expect(host.textContent).toBe(m.files_film_webgpu_still());
    await act(async () => {
      img?.dispatchEvent(new window.Event('error'));
    });
    expect(host.textContent).toBe(m.files_film_webgpu_title());
    await show('/fresh.webp');
    expect(host.querySelector('img')?.getAttribute('src')).toBe('/fresh.webp');
    vi.stubGlobal(
      'Worker',
      class extends DrawnFilmWorker {
        postMessage() {
          this.dispatchEvent(new Event('error'));
        }
      }
    );
    await act(async () =>
      root.render(
        <FilmView
          embedded
          id="failed"
          name="Circle"
          still="/circle.webp"
          url="/missing.cmv"
        />
      )
    );
    expect(host.querySelector('img')?.getAttribute('src')).toBe('/circle.webp');
    expect(host.textContent).toBe(m.film_playback_still());
  } finally {
    await act(async () => root.unmount());
  }
});
