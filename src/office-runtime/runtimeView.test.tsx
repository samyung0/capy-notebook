import { Suspense } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { runtimeView } from './runtimeView';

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
