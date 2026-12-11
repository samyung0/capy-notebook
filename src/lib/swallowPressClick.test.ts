import { afterEach, expect, it, vi } from 'vitest';
import { swallowPressClick } from './swallowPressClick';

afterEach(() => {
  vi.unstubAllGlobals();
});

type Listener = (event: object) => void;

/** A window that keeps its listeners, then the press. */
function press() {
  const listeners = new Map<string, Listener>();
  vi.stubGlobal('addEventListener', (type: string, listener: Listener) =>
    listeners.set(type, listener)
  );
  vi.stubGlobal('removeEventListener', (type: string) =>
    listeners.delete(type)
  );
  swallowPressClick();
  const click = () => {
    const event = {
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
    };
    listeners.get('click')?.(event);
    return event;
  };
  return { click, listeners };
}

it('swallows the click the press ends with, wherever it lands, and only that one', () => {
  const { click, listeners } = press();
  const ending = click();
  expect(ending.preventDefault).toHaveBeenCalled();
  expect(ending.stopPropagation).toHaveBeenCalled();
  expect(listeners.size).toBe(0);
});

it('lets the next press have its click when this one sent none', () => {
  const { click, listeners } = press();
  listeners.get('pointerdown')?.({});
  expect(click().stopPropagation).not.toHaveBeenCalled();
});
