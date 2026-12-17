import { readDocumentMode } from '../materials/openItem';
import type { OfficeFormat, OfficeMode } from './officeProtocol';
import {
  getOfficeRuntimeConfig,
  officeHint,
  runtimeFrameUrl,
} from './officeRuntimeConfig';

const standalonePath = /^\/files\/([^/]+)\/?$/;
const workspacePath = /^\/workspaces\/[^/]+\/?$/;

// Only public viewer code may start from the URL. The route still owns all
// reads and the host sends bytes only after the normal permission checks.
export function initialFile(url: URL) {
  const standalone = standalonePath.exec(url.pathname);
  if (standalone) return standalone[1];
  if (workspacePath.test(url.pathname))
    return url.searchParams.get('file') || undefined;
}

interface Startup {
  claimed?: HTMLIFrameElement;
  dispose?: () => void;
  done: Promise<void>;
  fileId: string;
  finish: () => void;
  frame?: HTMLIFrameElement;
  mode: OfficeMode;
  timeout: number;
}

let started = false;
let startup: Startup | undefined;
const greetings = new WeakMap<HTMLIFrameElement, MessageEvent<unknown>>();

/** Called from the small HTML entry and from the app (dev or a late entry). */
export function startOfficeEntry() {
  if (started) return;
  started = true;
  const url = new URL(location.href);
  const fileId = initialFile(url);
  if (!fileId) return;
  const requested = url.searchParams.get('mode');
  const mode =
    requested === 'view' || requested === 'edit'
      ? requested
      : readDocumentMode({ id: fileId, kind: 'file' });
  let finish!: () => void;
  const done = new Promise<void>((resolve) => {
    finish = resolve;
  });
  startup = {
    done,
    fileId,
    finish,
    mode,
    // Same lifetime as an untaken sourceOpen, including an interrupted boot.
    timeout: window.setTimeout(() => finishOfficeEntry(fileId), 30_000),
  };
  const hint = officeHint(url.searchParams.get('office'));
  if (hint) prepareOfficeFrame(fileId, hint);
}

export function afterOfficeEntry(run: () => void) {
  if (startup) void startup.done.then(run);
  else run();
}

export function finishOfficeEntry(fileId: string) {
  if (startup?.fileId !== fileId) return;
  clearTimeout(startup.timeout);
  startup.dispose?.();
  startup.frame?.remove();
  startup.finish();
  startup = undefined;
}

export function keepOfficeEntry(fileId: string | undefined) {
  if (startup && startup.fileId !== fileId) finishOfficeEntry(startup.fileId);
}

export function prepareOfficeFrame(fileId: string, format: OfficeFormat) {
  const entry = startup;
  if (
    !entry ||
    entry.fileId !== fileId ||
    entry.claimed ||
    !document.body?.moveBefore
  )
    return;
  const config = getOfficeRuntimeConfig();
  if (config.error) return;
  const src = runtimeFrameUrl(config.url, format, entry.mode);
  if (entry.frame?.src === src) return;
  entry.dispose?.();
  entry.frame?.remove();
  const frame = document.createElement('iframe');
  frame.hidden = true;
  frame.allow = config.allow;
  frame.setAttribute('sandbox', config.sandbox);
  frame.src = src;
  // The sole greeting may arrive before React mounts the listener.
  function receive(event: MessageEvent<unknown>) {
    if (event.origin !== config.origin || event.source !== frame.contentWindow)
      return;
    if (
      typeof event.data === 'object' &&
      event.data &&
      'type' in event.data &&
      event.data.type === 'initialized'
    )
      greetings.set(frame, event);
  }
  entry.frame = frame;
  entry.dispose = () => window.removeEventListener('message', receive);
  window.addEventListener('message', receive);
  document.body.append(frame);
}

/** A normal DOM reparent would navigate the iframe again. */
export function adoptOfficeFrame(
  fileId: string,
  src: string,
  slot: HTMLElement
) {
  const entry = startup;
  if (entry?.fileId !== fileId || !entry.frame) return;
  const frame = entry.frame;
  entry.frame = undefined;
  entry.claimed = frame;
  if (frame.src === src && frame.isConnected && slot.isConnected) {
    try {
      slot.moveBefore(frame, null);
      frame.hidden = false;
      return frame;
    } catch {
      // The frame could not move atomically. Mount a fresh runtime in the slot.
    }
  }
  entry.dispose?.();
  frame.remove();
}

export function takeOfficeGreeting(frame: HTMLIFrameElement) {
  if (startup?.claimed === frame) startup.dispose?.();
  const event = greetings.get(frame);
  greetings.delete(frame);
  return event;
}
