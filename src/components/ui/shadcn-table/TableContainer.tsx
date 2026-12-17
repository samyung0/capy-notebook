// Adapted from shadcn-table's ST_TableContainer and useST_HorizontalOverflow.
// See THIRD-PARTY-NOTICES.md. Native scrolling with an edge cue on each hidden side.
import { type ReactNode, type RefObject, useLayoutEffect } from 'react';

export function TableContainer({ children }: { children: ReactNode }) {
  return (
    <div
      className="supports-[not_selector(::-webkit-scrollbar)]:scrollbar-thin data-overflow-start:mask-l-from-[calc(100%-14px)] data-overflow-end:mask-r-from-[calc(100%-14px)] relative min-w-0 max-w-full data-overflow-end:overflow-auto data-overflow-start:overflow-auto [&::-webkit-scrollbar-thumb]:rounded-full [&::-webkit-scrollbar-thumb]:bg-divider [&::-webkit-scrollbar-track]:bg-transparent [&::-webkit-scrollbar]:h-2 [&::-webkit-scrollbar]:w-2"
      data-table-scroll
    >
      {children}
    </div>
  );
}

// Horizontal overflow captures vertical sticky positioning, so in that
// case move the real header with the panel, keeping sort and resize intact.
export function useTableScroll(
  ref: RefObject<HTMLTableElement | null>,
  sticky: boolean,
  frosted: boolean
) {
  useLayoutEffect(() => {
    const table = ref.current;
    const head = table?.tHead;
    if (!sticky || !table || !head || typeof ResizeObserver === 'undefined')
      return;
    const body = table.tBodies[0];
    const box = table.parentElement?.hasAttribute('data-table-scroll')
      ? table.parentElement
      : null;
    if (!box && !frosted) return;
    let panel = box ? box.parentElement : table.parentElement;
    while (
      panel &&
      !['auto', 'scroll'].includes(getComputedStyle(panel).overflowY)
    ) {
      panel = panel.parentElement;
    }
    let frame = 0;
    let overflow = false;
    const measure = () => {
      frame = 0;
      if (box) {
        const scrolled = Math.abs(box.scrollLeft);
        // Sort buttons extend their hit area a few pixels beyond the table.
        const remaining = table.offsetWidth - box.clientWidth;
        overflow = remaining > 1;
        box.toggleAttribute('data-overflow-start', overflow && scrolled > 1);
        box.toggleAttribute('data-overflow-end', scrolled < remaining - 1);
      }
      const top =
        panel && (overflow || frosted)
          ? panel.getBoundingClientRect().top -
            table.getBoundingClientRect().top
          : 0;
      const offset = Math.max(
        0,
        Math.min(top, table.offsetHeight - head.offsetHeight)
      );
      head.style.translate = overflow && offset ? `0 ${offset}px` : '';
      // WebKit and masked scrollers can paint sharp rows through a blurred
      // table header. Hide just the portion of the body beneath it.
      if (body && frosted)
        body.style.clipPath = offset ? `inset(${offset}px 0 0)` : '';
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(measure);
    };
    const pin = () => {
      if (overflow || frosted) schedule();
    };
    measure();
    panel?.addEventListener('scroll', pin, { passive: true });
    box?.addEventListener('scroll', schedule, { passive: true });
    const observer = new ResizeObserver(schedule);
    if (panel) observer.observe(panel);
    if (box) observer.observe(box);
    observer.observe(table);
    return () => {
      panel?.removeEventListener('scroll', pin);
      box?.removeEventListener('scroll', schedule);
      observer.disconnect();
      cancelAnimationFrame(frame);
      if (body) body.style.clipPath = '';
      head.style.translate = '';
    };
  }, [ref, sticky, frosted]);
}
