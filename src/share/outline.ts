/** The Worker renders ordinary fragment links. Track the section crossing
 * the reading line without measuring every heading on long, streamed notes. */
export function bindOutline() {
  const nav = document.querySelector<HTMLElement>('.reader-outline');
  const scroll = nav?.closest<HTMLElement>('.reader-scroll');
  const toggle = nav?.querySelector('button');
  if (!(nav && scroll && toggle)) return;
  const main = scroll.querySelector('main');
  if (!main || typeof ResizeObserver === 'undefined') return;
  const entries = [...nav.querySelectorAll('a')].flatMap((link) => {
    const target = document.getElementById(link.hash.slice(1));
    return target ? [{ link, target }] : [];
  });
  if (!entries.length) return;
  const controller = new AbortController();
  const { signal } = controller;
  nav.addEventListener(
    'click',
    (event) => {
      const open =
        toggle.contains(event.target as Node) &&
        toggle.getAttribute('aria-expanded') !== 'true';
      toggle.setAttribute('aria-expanded', String(open));
    },
    { signal }
  );

  let current: HTMLAnchorElement | undefined;
  let frame = 0;
  const update = () => {
    frame = 0;
    let low = 0;
    let high = entries.length;
    const line = Math.min(140, window.innerHeight / 4);
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (entries[mid].target.getBoundingClientRect().top <= line)
        low = mid + 1;
      else high = mid;
    }
    const atEnd =
      scroll.scrollTop > 0 &&
      scroll.scrollTop + scroll.clientHeight >= scroll.scrollHeight - 2;
    const next = entries[atEnd ? entries.length - 1 : low - 1]?.link;
    if (current === next) return;
    current?.removeAttribute('aria-current');
    current = next;
    if (!current) return;
    current.setAttribute('aria-current', 'location');
    if (nav.scrollHeight > nav.clientHeight) {
      const top = current.offsetTop - nav.scrollTop;
      if (top < 0 || top + current.offsetHeight > nav.clientHeight)
        nav.scrollTop = current.offsetTop - nav.clientHeight / 2;
    }
  };
  const schedule = () => {
    frame ||= requestAnimationFrame(update);
  };
  scroll.addEventListener('scroll', schedule, { passive: true, signal });
  const resize = new ResizeObserver(schedule);
  resize.observe(main);
  schedule();
  return () => {
    controller.abort();
    resize.disconnect();
    cancelAnimationFrame(frame);
  };
}
