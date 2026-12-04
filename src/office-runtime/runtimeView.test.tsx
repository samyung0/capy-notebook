import { parseHTML } from 'linkedom';
import { Suspense, useEffect } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { getLocale, m } from '@/i18n';
import { runtimeView } from './runtimeView';

// The locale resolves before a window exists, then linkedom's document goes
// in before react-dom/client loads (as FileViewer.test.tsx).
getLocale();
const { document, window } = parseHTML(
  '<!doctype html><html><body><div id="root"></div></body></html>'
);
Object.assign(globalThis, { document, IS_REACT_ACT_ENVIRONMENT: true, window });
const { act } = await import('react');
const { createRoot } = await import('react-dom/client');

it('draws a viewer the boot already loaded without the Suspense fallback', () => {
  const module = { Viewer: () => <p>viewer</p> };
  const chunk = Object.assign(async () => module, { loaded: () => module });
  const Viewer = runtimeView(chunk, (loaded) => loaded.Viewer);
  expect(
    renderToStaticMarkup(
      <Suspense fallback={<p>loading</p>}>
        <Viewer />
      </Suspense>
    )
  ).toBe('<p>viewer</p>');
});

// Q883 A: a viewer whose chunk is still loading shows the runtime's loading
// screen without suspending, then draws once the chunk arrives.
it('shows the loading screen while the chunk loads, then mounts the viewer once', async () => {
  let mounts = 0;
  function Loaded() {
    useEffect(() => {
      mounts += 1;
    }, []);
    return <p>viewer</p>;
  }
  let arrive!: (module: { Viewer: typeof Loaded }) => void;
  let module: { Viewer: typeof Loaded } | undefined;
  const chunk = Object.assign(
    () =>
      new Promise<{ Viewer: typeof Loaded }>((resolve) => {
        arrive = resolve;
      }).then((value) => {
        module = value;
        return value;
      }),
    { loaded: () => module }
  );
  const Viewer = runtimeView(chunk, (loaded) => loaded.Viewer);
  const container = document.getElementById('root') as never as HTMLElement;
  const root = createRoot(container);
  await act(async () => root.render(<Viewer />));
  expect(container.textContent).toContain(m.files_office_runtime_loading());
  await act(async () => arrive({ Viewer: Loaded }));
  expect(container.textContent).toBe('viewer');
  expect(mounts).toBe(1);
  await act(async () => root.unmount());
});
