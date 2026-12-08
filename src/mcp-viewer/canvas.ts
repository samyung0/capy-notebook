/* The canvas viewer, an MCP App (D3, Epo 2026-12-05). After an edit_canvas or
 * create_canvas result it asks the app-only view_canvas for the board's saved state
 * and draws it as the lists' preview does, plane labels and formulas included (D9).
 * View-only, with no room. Built into one HTML page by scripts/build-mcp-viewer.ts. */
import { ArrowRight04Icon } from '@hugeicons/core-free-icons';
import { BoardLoadError } from '@/features/blocksuite/boardLoad';
import { drawBoardPreview } from '@/features/blocksuite/boardPreview';
import { m } from '@/i18n';
import { connectHost, type HostContext, type ToolResult } from './bridge';
import { loadKatexFonts } from './katexFonts';

/** The picture's height for its width, kept between these, in CSS pixels; cropped to
 * the drawing, a wide board comes out shorter. */
const HEIGHT_SHARE = 0.75;
const MIN_HEIGHT = 240;
const MAX_HEIGHT = 560;
/** Where view_canvas's result carries the board in its _meta (mcpserver viewerKey). */
const VIEWER_KEY = 'capy/viewer';

const byId = (id: string) => document.getElementById(id) as HTMLElement;
const title = byId('title');
const open = byId('open');
const paper = byId('paper');
const label = document.createElement('span');

const fonts = loadKatexFonts();
/** The shown result's canvas link, for Open in Capy. */
let link: string | undefined;
/** The board drawn, as view_canvas gave it, and the width it was drawn at. */
let board: string | undefined;
let drawnWidth = 0;
/** The latest load, so an older answer arriving late is dropped. */
let loads = 0;
/** The message shown in place of a board, read again when the locale changes. */
let message: (() => string) | null = null;

const host = connectHost({ context: applyContext, result: show });
open.replaceChildren(label);
open.insertAdjacentHTML('beforeend', icon(ArrowRight04Icon));
label.textContent = m.mcp_canvas_open();
open.addEventListener('click', () => {
  // The host may ask the person first, or refuse; it says so itself.
  if (link) host.openLink(link).catch(() => undefined);
});
showMessage(() => m.mcp_canvas_loading());

host.ready.then(
  // The host fits its frame to the page; a new width draws the board again.
  () =>
    new ResizeObserver(() => {
      if (board && paper.clientWidth !== drawnWidth) draw();
      host.sizeChanged(
        Math.ceil(window.innerWidth),
        Math.ceil(document.documentElement.getBoundingClientRect().height)
      );
    }).observe(document.documentElement),
  () => showMessage(() => m.mcp_canvas_failed())
);

function applyContext({ locale, styles, theme }: HostContext) {
  const root = document.documentElement;
  if (theme) root.style.colorScheme = theme;
  for (const [name, value] of Object.entries(styles?.variables ?? {}))
    if (value !== undefined) root.style.setProperty(name, value);
  if (locale && locale !== root.lang) {
    root.lang = locale;
    label.textContent = m.mcp_canvas_open();
    if (message) showMessage(message);
  }
}

async function show({ structuredContent }: ToolResult) {
  const { file_id: fileId, title: name, url } = structuredContent ?? {};
  title.textContent = typeof name === 'string' ? name : '';
  link = typeof url === 'string' ? url : undefined;
  open.hidden = !link;
  const load = ++loads;
  if (typeof fileId !== 'string') {
    board = undefined;
    showMessage(() => m.mcp_canvas_none());
    return;
  }
  // A board already drawn stays until the new one is ready.
  if (!board) showMessage(() => m.mcp_canvas_loading());
  try {
    const view = await host.callTool('view_canvas', { file_id: fileId });
    // The board comes in the result's _meta, which hosts keep from the model.
    const { state, title: viewTitle } = (view._meta?.[VIEWER_KEY] ??
      {}) as Record<string, unknown>;
    if (view.isError || typeof state !== 'string')
      throw new Error('view_canvas gave no board');
    await fonts;
    if (load !== loads) return;
    if (typeof viewTitle === 'string') title.textContent = viewTitle;
    board = state;
    draw();
  } catch {
    if (load !== loads) return;
    board = undefined;
    showMessage(() => m.mcp_canvas_failed());
  }
}

function draw() {
  if (!board) return;
  const width = paper.clientWidth;
  if (!width) return;
  drawnWidth = width;
  const height = Math.min(
    Math.max(width * HEIGHT_SHARE, MIN_HEIGHT),
    MAX_HEIGHT
  );
  try {
    // The preview escapes every text and checks every colour it writes.
    paper.innerHTML = drawBoardPreview(
      board,
      { height, width },
      'workspace',
      true,
      { refresh: drawSoon }
    );
    message = null;
  } catch (error) {
    if (!(error instanceof BoardLoadError)) throw error;
    board = undefined;
    showMessage(() => m.mcp_canvas_unreadable());
  }
}

/** Formulas are laid out one by one: one drawing for those ready by then. */
let drawing = false;
function drawSoon() {
  if (drawing) return;
  drawing = true;
  setTimeout(() => {
    drawing = false;
    draw();
  }, 0);
}

function showMessage(text: () => string) {
  message = text;
  const line = document.createElement('p');
  line.className = 'message';
  line.textContent = text();
  paper.replaceChildren(line);
}

/** A Hugeicons icon as the app's Icon draws it. */
function icon(parts: typeof ArrowRight04Icon) {
  const paths = parts.map(([, { d }]) => `<path d="${d}"/>`).join('');
  return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
}
