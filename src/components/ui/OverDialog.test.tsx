import { parseHTML } from 'linkedom';
import { expect, it, vi } from 'vitest';

// linkedom's document goes in before react-dom/client loads.
const { document, window } = parseHTML(
  '<!doctype html><html><body><div id="root"></div></body></html>'
);
// Radix's focus scope dispatches a CustomEvent and restores focus on unmount,
// which need linkedom's classes.
Object.assign(globalThis, {
  CustomEvent: window.CustomEvent,
  document,
  HTMLElement: window.HTMLElement,
  HTMLInputElement: window.HTMLInputElement,
  IS_REACT_ACT_ENVIRONMENT: true,
  window,
});

function pressEscape() {
  const event = new window.Event('keydown', { cancelable: true });
  Object.defineProperty(event, 'key', { value: 'Escape' });
  document.dispatchEvent(event);
  return event;
}

// The drawing board over a bank question's dialog (Epo 2026-12-08). The
// dialog under it is a Radix dismissable layer, as here; the board's plane
// editor closes on an Escape nothing prevented.
it("takes Escape from the dialog under it and leaves it to the layer's own controls", async () => {
  const { act } = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { DismissableLayer } = await import('radix-ui/internal');
  const { OverDialog } = await import('./OverDialog');
  const dismissUnder = vi.fn();
  const dismissOver = vi.fn();
  const root = createRoot(document.getElementById('root') as never);
  const render = (layer: boolean, dialogOver: boolean) =>
    act(async () =>
      root.render(
        <DismissableLayer.Root onDismiss={dismissUnder}>
          {layer && <OverDialog area={{ current: null }} />}
          {dialogOver && <DismissableLayer.Root onDismiss={dismissOver} />}
        </DismissableLayer.Root>
      )
    );

  await render(false, false);
  await render(true, false);
  expect(pressEscape().defaultPrevented).toBe(false);
  expect(dismissUnder).not.toHaveBeenCalled();

  // A dialog the board opens over itself closes on Escape as usual.
  await render(true, true);
  pressEscape();
  expect(dismissOver).toHaveBeenCalledOnce();
  expect(dismissUnder).not.toHaveBeenCalled();

  await render(false, false);
  pressEscape();
  expect(dismissUnder).toHaveBeenCalledOnce();
  await act(async () => root.unmount());
});

// Review nit 11: BlockSuite's popups sit on the body, outside the board. The
// board's lock still keeps the board itself from scrolling the page, and lets
// wheel scrolling through in those popups.
it('lets wheel scrolling through in the popups the layer adds to the body', async () => {
  const { act } = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { OverDialog } = await import('./OverDialog');
  // What react-remove-scroll reads of a target inside the area: nothing
  // scrolls there, and nothing is selected.
  Object.assign(globalThis, {
    Element: window.Element,
    getComputedStyle: () => ({
      direction: 'ltr',
      overflowX: 'visible',
      overflowY: 'visible',
    }),
  });
  Object.assign(window, {
    getComputedStyle: globalThis.getComputedStyle,
    getSelection: () => null,
  });
  const area = document.createElement('div');
  const inArea = document.createElement('div');
  area.append(inArea);
  const popup = document.createElement('div');
  const host = document.createElement('div');
  document.body.append(area, popup, host);
  const root = createRoot(host as never);
  await act(async () => root.render(<OverDialog area={{ current: area }} />));
  const wheel = (target: Element) => {
    const event = new window.Event('wheel', {
      bubbles: true,
      cancelable: true,
    });
    Object.assign(event, { deltaX: 0, deltaY: 40 });
    target.dispatchEvent(event);
    return event.defaultPrevented;
  };
  expect(wheel(inArea)).toBe(true);
  expect(wheel(popup)).toBe(false);
  await act(async () => root.unmount());
});
