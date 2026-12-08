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
