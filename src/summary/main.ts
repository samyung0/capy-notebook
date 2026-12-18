import fileIcons from '@/assets/catppuccin.svg?no-inline';
import { bindPublicChrome } from '@/components/app/publicChrome';
import { afterPaint } from '@/lib/afterPaint';
import { applyFullStyles } from '@/lib/fullStyles';

/* The Worker renders the whole page, header included; this wires
   the theme and topic buttons, points the file icons at the sprite and counts the view,
   without React. */

bindPublicChrome();
const toggle = document.querySelector<HTMLButtonElement>('.summary-toggle');
if (toggle) {
  const topics = Array.from(
    document.querySelectorAll<HTMLDetailsElement>('.summary-topic')
  );
  const sync = () => {
    toggle.dataset.collapse = String(topics.every((topic) => topic.open));
  };
  toggle.addEventListener('click', () => {
    const open = toggle.dataset.collapse !== 'true';
    for (const topic of topics) topic.open = open;
    sync();
  });
  for (const topic of topics) topic.addEventListener('toggle', sync);
  sync();
  toggle.hidden = false;
}

// Everything below that downloads waits for first paint.
const painted = afterPaint();
// The page arrives with only the CSS its HTML uses; the theme
// switch is covered, and the rest is applied here.
void painted.then(applyFullStyles);

// The summary and file panel reference the same Vite-hashed sprite.
for (const icon of document.querySelectorAll<SVGUseElement>(
  'use[data-file-icon]'
)) {
  icon.setAttribute('href', `${fileIcons}#${icon.dataset.fileIcon}`);
}

// A file can become hidden between rendering the outline and opening a topic.
for (const image of document.querySelectorAll<HTMLImageElement>(
  '.summary-thumb img'
)) {
  if (image.complete && !image.naturalWidth) image.remove();
  else image.addEventListener('error', () => image.remove(), { once: true });
}

const workspaceId = document.querySelector<HTMLElement>('[data-workspace-id]')
  ?.dataset.workspaceId;
// Analytics loads after the page, never ahead of it.
if (workspaceId)
  void painted.then(async () => {
    const { track } = await import('@/lib/analytics');
    track('summary_viewed', { workspaceId });
  });
