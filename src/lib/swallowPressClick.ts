/** Swallows the click the current press ends with, for a press that opens
 * something over the pressed control. The phone nav drawer slides in under
 * the finger, so that click landed on whatever part of it was there by then:
 * its close button closed it again 0.1 s after opening (1 tap in 12 on a
 * Xiaomi 13T, 2026-12-04), and a row would navigate. A scroll that takes the
 * touch sends no click; the next press drops the wait. */
export function swallowPressClick() {
  const swallow = (event: MouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    done();
  };
  const done = () => {
    removeEventListener('click', swallow, true);
    removeEventListener('pointercancel', done, true);
    removeEventListener('pointerdown', done, true);
  };
  addEventListener('click', swallow, true);
  addEventListener('pointercancel', done, true);
  addEventListener('pointerdown', done, true);
}
