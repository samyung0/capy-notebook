import { captureException } from '@sentry/react';
import { describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { setHeld } from '@/features/collaboration/held';
import { RoomProvider } from '@/features/collaboration/roomProvider';
import { m } from '@/i18n';
import {
  deliverToEngine,
  frameBannerAction,
  frameCanEdit,
  frameRequestLimit,
  keepsFocus,
  keepZoom,
  officeNotices,
  openRequestedPresenter,
  renderLimit,
  reportOfficeFontFailure,
  viewLoadRecord,
} from './useOfficeRuntime';

import {
  createRoomFrames,
  opensAtSizeLimit,
  SOURCE_IFRAME_ORIGIN,
} from './useSourceSession';

vi.mock('@sentry/react', () => ({ captureException: vi.fn() }));

// Capy's vitest has no DOM, so these elements are outside any dialog or menu
// (`closest` finds nothing); the e2e checks an open menu.
function element(
  tagName: string,
  {
    editable = false,
    shadowFocus,
  }: { editable?: boolean; shadowFocus?: Element } = {}
): Element {
  return {
    closest: () => null,
    isContentEditable: editable,
    shadowRoot: shadowFocus ? { activeElement: shadowFocus } : null,
    tagName,
  } as unknown as Element;
}

// The zoom is kept while the file stays open (Epo 2026-10-06), across a room
// swap's views too: the view on screen leaves it to the next one, which opens
// at it; a view building hidden leaves nothing.
describe("an Office frame's zoom", () => {
  it('goes from the view on screen to the next view a swap opens', () => {
    const swap = { building: false, zoom: { current: undefined } };
    const shown = { current: undefined };
    keepZoom(1.5, shown, swap);
    expect(shown.current).toBe(1.5);
    expect(swap.zoom.current).toBe(1.5);
    const next = { current: swap.zoom.current };
    keepZoom(1.5, next, { ...swap, building: true });
    keepZoom(2, shown, swap);
    keepZoom(1.25, next, { ...swap, building: true });
    expect(swap.zoom.current).toBe(2);
    expect(next.current).toBe(1.25);
  });
});

describe('the focus a newly opened DOCX leaves alone', () => {
  it('is a field taking typing, also behind a shadow root', () => {
    expect(keepsFocus(element('TEXTAREA'))).toBe(true);
    expect(keepsFocus(element('INPUT'))).toBe(true);
    expect(keepsFocus(element('DIV', { editable: true }))).toBe(true);
    const sink = element('SPAN', { editable: true });
    expect(keepsFocus(element('MATH-FIELD', { shadowFocus: sink }))).toBe(true);
  });

  it('is not a button, a shadow host without a typing field, nor the page', () => {
    expect(keepsFocus(element('BUTTON'))).toBe(false);
    expect(
      keepsFocus(element('MATH-FIELD', { shadowFocus: element('BUTTON') }))
    ).toBe(false);
    expect(keepsFocus(element('BODY'))).toBe(false);
    expect(keepsFocus(null)).toBe(false);
  });
});

// Security regression (ribbon review: banner-action gesture): a compromised
// frame could raise a strip and fire Download draft or Reload with no click.
describe('a strip click the frame reports', () => {
  it("runs only with the user's gesture, and not where the browser can't say", () => {
    const run = vi.fn();
    frameBannerAction(0, run, { isActive: false });
    expect(run).not.toHaveBeenCalled();
    frameBannerAction('close', run, undefined);
    expect(run).not.toHaveBeenCalled();
    frameBannerAction(1, run, { isActive: true });
    expect(run).toHaveBeenCalledExactlyOnceWith(1);
  });
});

// Security regression (pptx-presenter REVIEW-1 nit): the sandboxed runtime
// asks Capy to open the presenter window; Capy opens one only for a command
// its menus mark `popup: 'presenter'`, never for any other id.
describe('a presenter window the frame asks for', () => {
  const item = (id: string, popup?: 'presenter') => ({
    edits: false,
    id,
    kind: 'item' as const,
    label: id,
    popup,
  });
  const menus = {
    actions: [],
    menus: [
      {
        id: 'view',
        items: [
          item('view.presenterView', 'presenter'),
          item('view.speakerNotes'),
        ],
        label: 'View',
      },
    ],
  };

  it('opens for the presenter command', () => {
    const open = vi.fn();
    openRequestedPresenter(menus, 'view.presenterView', open);
    expect(open).toHaveBeenCalledWith('view.presenterView');
  });

  it('opens for no other id, and for nothing before the menus arrive', () => {
    const open = vi.fn();
    for (const id of ['view.speakerNotes', 'https://evil.example', ''])
      openRequestedPresenter(menus, id, open);
    openRequestedPresenter(null, 'view.presenterView', open);
    expect(open).not.toHaveBeenCalled();
  });
});

describe('the notices a frame shows', () => {
  it('toasts a notice once per frame, and again in a new frame', () => {
    const toast = vi.fn();
    const notices = officeNotices(toast);
    for (let key = 0; key < 3; key += 1)
      notices.show('equation-text', 2_097_152);
    expect(toast).toHaveBeenCalledTimes(1);
    expect(toast).toHaveBeenCalledWith(m.files_office_equation_text());
    notices.frame();
    notices.show('equation-text', 2_097_152);
    expect(toast).toHaveBeenCalledTimes(2);
  });

  it('toasts every refused image, naming the session cap for its size', () => {
    const toast = vi.fn();
    const notices = officeNotices(toast);
    for (let pick = 0; pick < 2; pick += 1) {
      notices.show('image-too-large', 2_097_152);
      notices.show('image-type', 2_097_152);
    }
    expect(toast.mock.calls).toEqual([
      [m.image_too_large({ limit: '2 MB' })],
      [m.image_unreadable()],
      [m.image_too_large({ limit: '2 MB' })],
      [m.image_unreadable()],
    ]);
  });

  it('toasts every refused spreadsheet clear, copy and cut', () => {
    const toast = vi.fn();
    const notices = officeNotices(toast);
    const kinds = ['edit-too-large', 'copy-too-large', 'copy-failed'] as const;
    for (let key = 0; key < 2; key += 1)
      for (const kind of kinds) notices.show(kind, 2_097_152);
    const titles = [
      m.files_office_edit_too_large(),
      m.files_office_copy_too_large(),
      m.files_office_copy_failed(),
    ];
    expect(toast.mock.calls).toEqual(
      [...titles, ...titles].map((title) => [title])
    );
  });

  // Q752 B: the runtime sends it once until the browser is back online, so
  // a slice failing after the retry shows it again in the same frame.
  it('toasts each DOCX font slice notice the runtime sends', () => {
    const toast = vi.fn();
    const notices = officeNotices(toast);
    notices.show('font-slice-unavailable', 2_097_152);
    notices.show('font-slice-unavailable', 2_097_152);
    expect(toast.mock.calls).toEqual([
      [m.files_office_font_slice_unavailable()],
      [m.files_office_font_slice_unavailable()],
    ]);
  });
});

// Q710 C: an XLSX face that failed keeps the browser's font with nothing
// shown; Sentry hears which family.
describe('an XLSX face the frame failed to load', () => {
  it('goes to Sentry with its family', () => {
    reportOfficeFontFailure('xlsx', 'Calibri', 'decode failed');
    expect(captureException).toHaveBeenCalledExactlyOnceWith(
      new Error('An XLSX font failed to load'),
      {
        extra: { cause: 'decode failed' },
        tags: { component: 'office-font', family: 'Calibri' },
      }
    );
  });

  // Q752 B: a DOCX font slice a server failed while editing, by its face.
  it('a DOCX font slice goes to Sentry with its face', () => {
    vi.mocked(captureException).mockClear();
    reportOfficeFontFailure('docx', 'NotoSansJP-Regular', 'HTTP 503');
    expect(captureException).toHaveBeenCalledExactlyOnceWith(
      new Error('A DOCX font slice failed to load'),
      {
        extra: { cause: 'HTTP 503' },
        tags: { component: 'office-font', family: 'NotoSansJP-Regular' },
      }
    );
  });
});

// Security regression (rate-limit review r3 S7): while the tab holds back its
// collaboration messages a DOCX or PPTX editor pauses; XLSX takes `sending`.
describe('the frame editing while the tab holds back', () => {
  const frame = { current: true, editable: true, sending: true };

  it('pauses a DOCX or PPTX editor', () => {
    expect(frameCanEdit({ ...frame, format: 'docx' })).toBe(false);
    expect(frameCanEdit({ ...frame, format: 'pptx' })).toBe(false);
    expect(frameCanEdit({ ...frame, format: 'docx', sending: false })).toBe(
      true
    );
  });

  it('leaves the XLSX editor to its own sending state', () => {
    expect(frameCanEdit({ ...frame, format: 'xlsx' })).toBe(true);
  });

  // Q688: an XLSX save waits for the hold to end before the frame answers.
  it("waits for the hold before a frame request's limit runs out", () => {
    vi.useFakeTimers();
    const expire = vi.fn();
    const holder = {};
    try {
      setHeld(holder, true);
      frameRequestLimit(expire);
      vi.advanceTimersByTime(90_000);
      expect(expire).not.toHaveBeenCalled();
      setHeld(holder, false);
      vi.advanceTimersByTime(30_000);
      expect(expire).toHaveBeenCalledTimes(1);
    } finally {
      setHeld(holder, false);
      vi.useRealTimers();
    }
  });
});

// Q804 A: Print clicked while a DOCX view's pages still arrive waits for
// them; its minute counts from `ready`.
describe("a render's limit", () => {
  it('starts when the waiting renders are started at ready', () => {
    vi.useFakeTimers();
    const expire = vi.fn();
    const waiting = new Set<() => void>();
    try {
      renderLimit(expire, waiting);
      vi.advanceTimersByTime(120_000);
      expect(expire).not.toHaveBeenCalled();
      for (const start of waiting) start();
      vi.advanceTimersByTime(60_000);
      expect(expire).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('an edit open at the size limit', () => {
  const full = { access: 'write', growthBudgetBytes: 0 };
  it('stops when nothing is left to admit and no drafts wait', () => {
    expect(opensAtSizeLimit(full, 0)).toBe(true);
    expect(opensAtSizeLimit({ ...full, growthBudgetBytes: 1 }, 0)).toBe(false);
  });

  it('still opens restored drafts, so they can be sent, copied out or discarded', () => {
    expect(opensAtSizeLimit(full, 2)).toBe(false);
  });

  it('leaves a read session (storage full) to its own banner', () => {
    expect(opensAtSizeLimit({ ...full, access: 'read' }, 0)).toBe(false);
  });
});

// Q549: an update landing in what the host document holds deleted reaches the
// host's update event collected, so a DOCX or PPTX engine, whose Undo can bring
// it back, takes the room's frame.
describe('what an editor engine takes from the room', () => {
  // The room's updates carry the provider as their origin.
  const room = Object.create(RoomProvider.prototype) as RoomProvider;

  /** A host holding a deleted story, and a peer's typing landing in it. */
  function landing() {
    const peer = new Y.Doc();
    const story = new Y.Text();
    peer.getMap('stories').set('story', story);
    story.insert(0, 'hello');
    const host = new Y.Doc();
    Y.applyUpdate(host, Y.encodeStateAsUpdate(peer), room);
    host.getMap('stories').delete('story');
    story.insert(5, ' PEER');
    const frame = Y.encodeStateAsUpdate(peer, Y.encodeStateVector(host));
    return { frame, host };
  }

  /** The host hearing `frame`, as `RoomProvider` applies a room update. */
  function arrive(
    host: Y.Doc,
    frames: ReturnType<typeof createRoomFrames>,
    frame: Uint8Array
  ) {
    frames.emit(frame);
    Y.applyUpdate(host, frame, room);
  }

  it.each(['docx', 'pptx'])(
    'hands %s the frame as it arrived, once',
    (format) => {
      const { frame, host } = landing();
      const frames = createRoomFrames();
      const delivered: Uint8Array[] = [];
      const stop = deliverToEngine(host, format, frames, (update) =>
        delivered.push(update)
      );
      arrive(host, frames, frame);
      expect(delivered).toEqual([frame]);
      stop();
      arrive(host, frames, frame);
      expect(delivered).toHaveLength(1);
    }
  );

  it.each(['docx', 'pptx'])(
    'hands %s what reaches the host another way, and nothing of its own',
    (format) => {
      const { frame, host } = landing();
      const delivered: Uint8Array[] = [];
      deliverToEngine(host, format, createRoomFrames(), (update) =>
        delivered.push(update)
      );
      const own = new Y.Doc();
      own.getText('own').insert(0, 'own');
      Y.applyUpdate(host, Y.encodeStateAsUpdate(own), SOURCE_IFRAME_ORIGIN);
      expect(delivered).toEqual([]);
      Y.applyUpdate(host, frame);
      expect(delivered).toHaveLength(1);
    }
  );

  it('leaves XLSX on the host document, frames unused', () => {
    const peer = new Y.Doc();
    peer.getText('cells').insert(0, 'a');
    const frame = Y.encodeStateAsUpdate(peer);
    const host = new Y.Doc();
    const frames = createRoomFrames();
    const delivered: Uint8Array[] = [];
    deliverToEngine(host, 'xlsx', frames, (update) => delivered.push(update));
    frames.emit(new Uint8Array([1, 2, 3]));
    expect(delivered).toEqual([]);
    Y.applyUpdate(host, frame, room);
    expect(delivered).toHaveLength(1);
  });
});

describe('the pages a DOCX View keeps (Q792 A)', () => {
  const read = (keep: boolean) => ({
    bytes: new ArrayBuffer(1),
    keep,
    kept: new ArrayBuffer(2),
    sha: 'a'.repeat(64),
  });

  // Q893 A: kept only under the link's SHA-256, for the view's own bytes
  // checked against it.
  it("keeps the frame's pages under the link's SHA-256 only for the view's own checked bytes", () => {
    const own = read(true);
    const kept = own.kept;
    expect(viewLoadRecord(own, own.bytes)).toEqual({
      keep: true,
      kept,
      sha: own.sha,
    });
    // The kept pages go to one load.
    expect(viewLoadRecord(own, own.bytes).kept).toBeUndefined();
    const unchecked = read(false);
    expect(viewLoadRecord(unchecked, unchecked.bytes).keep).toBe(false);
  });

  it('keeps nothing after an Edit export or for an own load', () => {
    const none = { keep: false, kept: undefined, sha: '' };
    // Leaving Edit shows the exported bytes, not the view's read.
    expect(viewLoadRecord(read(true), new ArrayBuffer(1))).toEqual(none);
    // A caller's own loader reads no link.
    expect(viewLoadRecord(null, new ArrayBuffer(1))).toEqual(none);
  });
});
