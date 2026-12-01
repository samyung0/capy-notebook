import { parseHTML } from 'linkedom';
import { act, useRef } from 'react';
import { afterEach, expect, it, vi } from 'vitest';

const { document, window } = parseHTML(
  '<!doctype html><html><body><div id="root"></div></body></html>'
);
Object.assign(globalThis, { document, IS_REACT_ACT_ENVIRONMENT: true, window });
const { createRoot } = await import('react-dom/client');
const { useNearScreen } = await import('./useNearScreen');

afterEach(() => vi.unstubAllGlobals());

// A note scrolls in its own area, which clips a margin on the page: an image
// there resolves as it nears that area (Epo 2026-12-01).
it('watches within the scroll area it is given', async () => {
  const observers: {
    callback: IntersectionObserverCallback;
    options?: IntersectionObserverInit;
  }[] = [];
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      constructor(
        callback: IntersectionObserverCallback,
        options?: IntersectionObserverInit
      ) {
        observers.push({ callback, options });
      }
      disconnect() {}
      observe() {}
    }
  );
  const area = document.createElement('div');
  let near = false;
  function Probe() {
    const box = useRef<HTMLDivElement>(null);
    ({ near } = useNearScreen(box, { root: area as never }));
    return <div ref={box} />;
  }
  const root = createRoot(document.getElementById('root') as never);
  try {
    await act(async () => root.render(<Probe />));
    expect(observers[0]?.options).toMatchObject({
      root: area,
      rootMargin: '100% 0px',
    });
    expect(near).toBe(false);
    await act(async () =>
      observers[0]?.callback([{ isIntersecting: true }] as never, {} as never)
    );
    expect(near).toBe(true);
  } finally {
    await act(async () => root.unmount());
  }
});
