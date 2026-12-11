import { afterEach, expect, it, vi } from 'vitest';
import { startPressFeedback } from './pressFeedback';

afterEach(() => {
  vi.unstubAllGlobals();
});

type Listener = (event: object) => void;

/** A document and window that keep their listeners, and one `.press` control. */
function page() {
  const onDocument = new Map<string, Listener>();
  const onWindow = new Map<string, Listener>();
  class FakeElement {
    attributes = new Set<string>();
    closest(selector: string) {
      return selector === '.press' ? this : null;
    }
    matches() {
      return false;
    }
    setAttribute(name: string) {
      this.attributes.add(name);
    }
    removeAttribute(name: string) {
      this.attributes.delete(name);
    }
  }
  vi.stubGlobal('Element', FakeElement);
  vi.stubGlobal('document', {
    addEventListener: (type: string, listener: Listener) =>
      onDocument.set(type, listener),
  });
  vi.stubGlobal('addEventListener', (type: string, listener: Listener) =>
    onWindow.set(type, listener)
  );
  vi.stubGlobal('removeEventListener', (type: string) => onWindow.delete(type));
  startPressFeedback();
  const control = new FakeElement();
  const down = (pointerType: string) =>
    onDocument.get('pointerdown')?.({
      isPrimary: true,
      pointerType,
      target: control,
    });
  return { control, down, onWindow };
}

it('marks a touched control pressed as the finger lands, until it lifts', () => {
  const { control, down, onWindow } = page();
  down('touch');
  expect(control.attributes.has('data-pressing')).toBe(true);
  onWindow.get('pointerup')?.({});
  expect(control.attributes.has('data-pressing')).toBe(false);
});

it('lets go when a scroll takes the touch', () => {
  const { control, down, onWindow } = page();
  down('touch');
  onWindow.get('pointercancel')?.({});
  expect(control.attributes.has('data-pressing')).toBe(false);
});

it('leaves a mouse press to :active', () => {
  const { control, down } = page();
  down('mouse');
  expect(control.attributes.has('data-pressing')).toBe(false);
});
