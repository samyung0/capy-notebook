import { DismissableLayer, FocusScope } from 'radix-ui/internal';
import { createContext, type RefObject } from 'react';
import { RemoveScroll } from 'react-remove-scroll';

/** True inside a modal dialog's content (DialogContent), portals included. */
export const InDialog = createContext(false);

/**
 * Lifts a full-screen layer over the modal dialog it opened from, such as the
 * drawing board a bank question's dialog opens (Epo 2026-12-08), for as long
 * as it is mounted. Mount it only inside a dialog (`InDialog`), and mark the
 * layer, a child of the page's body, `data-over-dialog`: the dialog turns
 * pointers off on the body, and the body takes them back while a marked layer
 * is shown (tailwind.css), popups the layer adds to the body included
 * (MathLive's keyboard).
 *
 * Each piece joins one of Radix's stacks as the newest entry. The focus scope
 * pauses the dialog's focus trap and puts focus back on unmount. The
 * dismissable layer becomes the highest one and the one turning outside
 * pointers off, so the dialog ignores Escape and presses outside itself while
 * it is up, leaving Escape unhandled for the layer's own controls. The scroll
 * lock, the newest, lets wheel and touch scrolling through in `area` (the
 * dialog's lets them through only in its own content); it works only while
 * `react-remove-scroll` is the one copy Radix uses, sharing its lock stack.
 * A dialog the layer opens over itself is newer still and works as usual.
 */
export function OverDialog({ area }: { area: RefObject<HTMLElement | null> }) {
  return (
    <>
      <FocusScope.Root
        className="hidden"
        onMountAutoFocus={(event) => event.preventDefault()}
      />
      <DismissableLayer.Root className="hidden" disableOutsidePointerEvents />
      <RemoveScroll allowPinchZoom removeScrollBar={false} shards={[area]}>
        <span className="hidden" />
      </RemoveScroll>
    </>
  );
}
