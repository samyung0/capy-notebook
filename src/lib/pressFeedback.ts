/**
 * Touch and pen presses on the app's buttons (the `press` utility, carried by
 * BASE_BUTTON_STYLE). Chrome on Android sets `:active` only as the finger
 * lifts, in the frame the action then holds, so a tap showed no press at all
 * (Xiaomi 13T, 2026-12-04). The control is marked `data-pressing` as the
 * finger lands instead, so the press is drawn before any work, and the mark
 * goes as the finger lifts or a scroll takes the touch (`pointercancel`). A
 * mouse keeps `:active`.
 */
export function startPressFeedback() {
  document.addEventListener(
    'pointerdown',
    (event) => {
      if (event.pointerType === 'mouse' || !event.isPrimary) return;
      const control =
        event.target instanceof Element
          ? event.target.closest<HTMLElement>('.press')
          : null;
      if (!control || control.matches(':disabled, [aria-disabled="true"]'))
        return;
      control.setAttribute('data-pressing', '');
      const release = () => {
        removeEventListener('pointerup', release, true);
        removeEventListener('pointercancel', release, true);
        control.removeAttribute('data-pressing');
      };
      addEventListener('pointerup', release, true);
      addEventListener('pointercancel', release, true);
    },
    { capture: true, passive: true }
  );
}
