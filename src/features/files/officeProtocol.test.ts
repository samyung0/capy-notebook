import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import {
  isOfficeHostMessage,
  isOfficePosition,
  isOutdatedOfficeRuntime,
  OFFICE_PROTOCOL_VERSION,
} from './officeProtocol';
import { isOfficeRuntimeMessage } from './officeRuntimeChecks';
import {
  isCurrentOfficeRuntimeMessage,
  officeRuntimeKey,
  replicaCatchUp,
} from './useOfficeRuntime';

describe('office host protocol', () => {
  it("carries a slide film's picture click, Capy's full screen and the film still", () => {
    const version = OFFICE_PROTOCOL_VERSION;
    const rect = { height: 90, width: 160, x: -20, y: 40 };
    const url = 'https://app.test/files/f1';
    expect(
      isOfficeRuntimeMessage({
        rect,
        revision: 1,
        type: 'linked-picture',
        url,
        version,
      })
    ).toBe(true);
    expect(
      isOfficeRuntimeMessage({
        revision: 1,
        type: 'linked-picture-close',
        version,
      })
    ).toBe(true);
    expect(
      isOfficeRuntimeMessage({
        revision: 1,
        type: 'request-fullscreen',
        version,
      })
    ).toBe(true);
    expect(
      isOfficeHostMessage({ active: true, type: 'fullscreen', version })
    ).toBe(true);
    expect(
      isOfficeHostMessage({
        bytes: new ArrayBuffer(4),
        link: url,
        mime: 'image/jpeg',
        name: 'Film.jpg',
        type: 'insert-picture',
        version,
      })
    ).toBe(true);
  });

  it('refuses a picture click without a drawable box or with a long link', () => {
    const click = (fields: Record<string, unknown>) =>
      isOfficeRuntimeMessage({
        rect: { height: 90, width: 160, x: 0, y: 0 },
        revision: 1,
        type: 'linked-picture',
        url: 'https://app.test/files/f1',
        version: OFFICE_PROTOCOL_VERSION,
        ...fields,
      });
    expect(click({ rect: undefined })).toBe(false);
    expect(click({ rect: { height: 90, width: 0, x: 0, y: 0 } })).toBe(false);
    expect(
      click({ rect: { height: 90, width: 160, x: Number.NaN, y: 0 } })
    ).toBe(false);
    expect(click({ url: `https://app.test/${'a'.repeat(2048)}` })).toBe(false);
  });

  it('requires a load to choose its first runtime mode', () => {
    const load = {
      bytes: new ArrayBuffer(4),
      canEdit: true,
      fileName: 'notes.docx',
      format: 'docx' as const,
      revision: 1,
      type: 'load' as const,
      version: OFFICE_PROTOCOL_VERSION,
    };

    expect(isOfficeHostMessage({ ...load, mode: 'view' })).toBe(true);
    expect(isOfficeHostMessage({ ...load, mode: 'edit' })).toBe(false);
    const edit = {
      ...load,
      collaboration: {
        clientId: 7,
        epoch: 1,
        initialUpdate: new ArrayBuffer(2),
        workerClientId: 9,
      },
      mode: 'edit',
    };
    const limits = { growthBudgetBytes: 0, imageMaxBytes: 2_097_152 };
    expect(isOfficeHostMessage({ ...edit, ...limits })).toBe(true);
    // The editor writes under the session's assigned client id (Q213).
    for (const clientId of [undefined, 0, 1.5])
      expect(
        isOfficeHostMessage({
          ...edit,
          ...limits,
          collaboration: { ...edit.collaboration, clientId },
        })
      ).toBe(false);
    // A DOCX edit names its layout worker's id (Q219), never leaving the
    // worker to draw one (Q226 L4); other formats name none.
    for (const workerClientId of [undefined, 0, 1.5])
      expect(
        isOfficeHostMessage({
          ...edit,
          ...limits,
          collaboration: { ...edit.collaboration, workerClientId },
        })
      ).toBe(false);
    const { workerClientId: _, ...withoutWorker } = edit.collaboration;
    expect(
      isOfficeHostMessage({
        ...edit,
        ...limits,
        collaboration: withoutWorker,
        format: 'xlsx',
      })
    ).toBe(true);
    expect(isOfficeHostMessage({ ...edit, ...limits, format: 'xlsx' })).toBe(
      false
    );
    // An editor always knows the payer's image cap and the room's growth
    // budget, which may be spent (0).
    for (const imageMaxBytes of [undefined, 0, -1, 1.5, '2097152'])
      expect(isOfficeHostMessage({ ...edit, ...limits, imageMaxBytes })).toBe(
        false
      );
    for (const growthBudgetBytes of [undefined, -1, 1.5, '0'])
      expect(
        isOfficeHostMessage({ ...edit, ...limits, growthBudgetBytes })
      ).toBe(false);
    expect(isOfficeHostMessage(load)).toBe(false);
  });

  it('does not allow an existing runtime to switch document engines in place', () => {
    expect(
      isOfficeHostMessage({
        mode: 'edit',
        type: 'set-mode',
        version: OFFICE_PROTOCOL_VERSION,
      })
    ).toBe(false);
    expect(
      isOfficeHostMessage({
        bytes: new ArrayBuffer(4),
        revision: 2,
        type: 'save-committed',
        version: OFFICE_PROTOCOL_VERSION,
      })
    ).toBe(false);
  });

  it('tells the runtime whether its update is still going out in pieces', () => {
    for (const pending of [true, false])
      expect(
        isOfficeHostMessage({
          pending,
          type: 'sending',
          version: OFFICE_PROTOCOL_VERSION,
        })
      ).toBe(true);
    expect(
      isOfficeHostMessage({ type: 'sending', version: OFFICE_PROTOCOL_VERSION })
    ).toBe(false);
  });

  it('accepts capability updates sent after the iframe loads', () => {
    expect(
      isOfficeHostMessage({
        canEdit: true,
        type: 'set-capabilities',
        version: OFFICE_PROTOCOL_VERSION,
      })
    ).toBe(true);
  });

  it("accepts only Capy's own styles, radii, themes and locales, with the narrow, compact and frosted flags", () => {
    const message = {
      compact: false,
      frosted: true,
      locale: 'zh',
      narrow: false,
      radius: 'normal',
      style: 'capy',
      theme: 'mocha',
      type: 'set-appearance',
      version: OFFICE_PROTOCOL_VERSION,
    };
    expect(isOfficeHostMessage(message)).toBe(true);
    expect(isOfficeHostMessage({ ...message, radius: 'pill' })).toBe(true);
    expect(isOfficeHostMessage({ ...message, style: 'notion' })).toBe(true);
    expect(isOfficeHostMessage({ ...message, radius: undefined })).toBe(false);
    expect(isOfficeHostMessage({ ...message, radius: 'round' })).toBe(false);
    expect(isOfficeHostMessage({ ...message, theme: 'dark' })).toBe(false);
    expect(isOfficeHostMessage({ ...message, style: undefined })).toBe(false);
    expect(isOfficeHostMessage({ ...message, narrow: undefined })).toBe(false);
    expect(isOfficeHostMessage({ ...message, compact: undefined })).toBe(false);
    expect(isOfficeHostMessage({ ...message, frosted: undefined })).toBe(false);
    expect(isOfficeHostMessage({ ...message, locale: 'zh-CN' })).toBe(false);
  });

  it('carries menu clicks, picked files and render requests to the runtime', () => {
    const version = OFFICE_PROTOCOL_VERSION;
    const accepted = [
      { id: 'zoom:125', type: 'menu-command', version },
      { id: 'insert-table', type: 'menu-command', value: '3x4', version },
      { id: 'r1', kind: 'print', type: 'render', version },
      { id: 'r2', kind: 'png', type: 'render', version },
      { id: 'r4', kind: 'thumbnail', type: 'render', version },
    ];
    for (const message of accepted)
      expect(isOfficeHostMessage(message)).toBe(true);
    expect(
      isOfficeHostMessage({ id: 'r3', kind: 'pdf', type: 'render', version })
    ).toBe(false);
    expect(
      isOfficeHostMessage({ id: 'x', type: 'menu-command', value: 3, version })
    ).toBe(false);
  });

  it('takes a strip, or none, only in the shape FileBanner draws', () => {
    const banner = {
      actions: [{ label: 'Download draft' }],
      closeable: false,
      inline: true,
      message: 'Could not save',
      tone: 'error',
    };
    const message = (value: unknown) => ({
      banner: value,
      type: 'set-banner',
      version: OFFICE_PROTOCOL_VERSION,
    });
    expect(isOfficeHostMessage(message(banner))).toBe(true);
    expect(isOfficeHostMessage(message(null))).toBe(true);
    expect(isOfficeHostMessage(message({ ...banner, tone: 'loud' }))).toBe(
      false
    );
    expect(isOfficeHostMessage(message({ ...banner, actions: 'x' }))).toBe(
      false
    );
    // The deleted strip's Button variants (Epo 2026-11-21), no others.
    const variant = (value: string) =>
      message({ ...banner, actions: [{ label: 'Download', variant: value }] });
    expect(isOfficeHostMessage(variant('dark'))).toBe(true);
    expect(isOfficeHostMessage(variant('ghost-hover'))).toBe(true);
    expect(isOfficeHostMessage(variant('danger'))).toBe(false);
  });

  it('takes a strip click, and the keyboard leaving the ribbon, with a revision', () => {
    const message = (type: string, extra: object) => ({
      revision: 1,
      type,
      version: OFFICE_PROTOCOL_VERSION,
      ...extra,
    });
    for (const action of [0, 2, 'close'])
      expect(isOfficeRuntimeMessage(message('banner-action', { action }))).toBe(
        true
      );
    for (const action of [-1, 1.5, 'open', null])
      expect(isOfficeRuntimeMessage(message('banner-action', { action }))).toBe(
        false
      );
    expect(isOfficeRuntimeMessage(message('ribbon-focus', {}))).toBe(true);
    expect(
      isOfficeRuntimeMessage(message('ribbon-focus', { revision: 'x' }))
    ).toBe(false);
  });

  // Security regression (ribbon review: frame-named ids on the tab line): the
  // frame draws on Capy's page and Capy runs what it clicks, so it can't name
  // one of Capy's commands or write what it likes there.
  it('refuses a tab line naming a Capy command or anything long', () => {
    const undo = { id: 'undo', kind: 'item', label: 'Undo' };
    const redo = { id: 'redo', kind: 'item', label: 'Redo' };
    const tab = { id: 'insert', label: 'Insert' };
    const menus = (ribbon: object) => ({
      actions: [],
      menus: [],
      revision: 1,
      ribbon: {
        collapsed: false,
        redo,
        tab: 'insert',
        tabs: [tab],
        undo,
        ...ribbon,
      },
      type: 'menus',
      version: OFFICE_PROTOCOL_VERSION,
    });
    expect(isOfficeRuntimeMessage(menus({}))).toBe(true);
    expect(isOfficeRuntimeMessage(menus({ tab: null }))).toBe(true);
    expect(
      isOfficeRuntimeMessage(
        menus({
          redo: { ...redo, id: 'edit.redo' },
          undo: { ...undo, id: 'edit.undo' },
        })
      )
    ).toBe(true);
    for (const ribbon of [
      { undo: { ...undo, id: 'capy.download' } },
      { redo: { ...redo, id: 'capy.save' } },
      { undo: { ...undo, id: 'redo' } },
      { undo: { ...undo, label: 'x'.repeat(41) } },
      { tabs: [{ ...tab, id: 'capy.download' }] },
      { tabs: [{ ...tab, id: 'INSERT' }] },
      { tabs: [{ ...tab, label: 'x'.repeat(41) }] },
      { tab: 'other' },
      { tabs: Array.from({ length: 13 }, () => tab) },
    ])
      expect(isOfficeRuntimeMessage(menus(ribbon))).toBe(false);
  });

  it('takes a load with a remembered ribbon only in its shape', () => {
    const load = (ribbon: unknown) => ({
      bytes: new ArrayBuffer(0),
      canEdit: true,
      fileName: 'a.docx',
      format: 'docx',
      mode: 'view',
      revision: 1,
      ribbon,
      type: 'load',
      version: OFFICE_PROTOCOL_VERSION,
    });
    expect(isOfficeHostMessage(load({ collapsed: true, tab: 'insert' }))).toBe(
      true
    );
    expect(isOfficeHostMessage(load({ collapsed: false, tab: null }))).toBe(
      true
    );
    expect(isOfficeHostMessage(load({ collapsed: 'yes', tab: null }))).toBe(
      false
    );
    expect(isOfficeHostMessage(load({ collapsed: true, tab: 3 }))).toBe(false);
  });

  // Q792 A: a DOCX View load hands over the pages kept for its bytes and
  // says whether a new record will be kept (Q894 A); the frame sends back
  // what it drew, or that the record failed to unpack (Q892 A).
  it('carries kept DOCX View pages both ways', () => {
    const load = {
      bytes: new ArrayBuffer(0),
      canEdit: false,
      fileName: 'a.docx',
      format: 'docx',
      keep: true,
      kept: new ArrayBuffer(8),
      mode: 'view',
      revision: 1,
      type: 'load',
      version: OFFICE_PROTOCOL_VERSION,
    };
    expect(isOfficeHostMessage(load)).toBe(true);
    for (const message of [
      { pages: new ArrayBuffer(8), type: 'keep' },
      { type: 'drop-kept' },
    ])
      expect(
        isOfficeRuntimeMessage({
          ...message,
          revision: 1,
          version: OFFICE_PROTOCOL_VERSION,
        })
      ).toBe(true);
  });

  it('accepts menus only in the shape the header draws', () => {
    const menus = (items: unknown[], actions: unknown[] = []) => ({
      actions,
      menus: [{ id: 'file', items, label: 'File' }],
      revision: 1,
      type: 'menus',
      version: OFFICE_PROTOCOL_VERSION,
    });
    const download = {
      icon: 'download',
      id: 'download',
      items: [{ id: 'capy.download', kind: 'item', label: 'Word document' }],
      kind: 'submenu',
      label: 'Download',
    };
    expect(
      isOfficeRuntimeMessage(
        menus(
          [
            { id: 'capy.save', kind: 'item', label: 'Save', shortcut: '⌘S' },
            { kind: 'separator' },
            download,
            { checked: true, id: 'show-outline', kind: 'item', label: 'X' },
            { id: 'insert-image', kind: 'item', label: 'Image', pick: 'image' },
            { id: 'insert-table', kind: 'grid' },
          ],
          [{ icon: 'presentation', id: 'view.present', label: 'Present' }]
        )
      )
    ).toBe(true);
    const nested = (depth: number): unknown =>
      depth
        ? {
            id: `d${depth}`,
            items: [nested(depth - 1)],
            kind: 'submenu',
            label: 'Deeper',
          }
        : { id: 'leaf', kind: 'item', label: 'Leaf' };
    for (const bad of [
      [{ icon: 'not-an-icon', id: 'a', kind: 'item', label: 'A' }],
      [{ id: 'a', kind: 'item', label: 'A', pick: 'pdf' }],
      [{ id: 'a', kind: 'item', label: '' }],
      [nested(4)],
    ])
      expect(isOfficeRuntimeMessage(menus(bad))).toBe(false);
    expect(
      isOfficeRuntimeMessage(
        menus([], [{ icon: 'not-an-icon', id: 'p', label: 'Present' }])
      )
    ).toBe(false);
    // PPTX Present: a split action whose items hand over full screen or
    // need the presenter window.
    const present = {
      fullscreen: true,
      icon: 'presentation',
      id: 'view.present',
      items: [
        { fullscreen: true, id: 'view.present', kind: 'item', label: 'A' },
        { kind: 'separator' },
        {
          id: 'view.presenterView',
          kind: 'item',
          label: 'B',
          popup: 'presenter',
        },
      ],
      label: 'Present',
    };
    expect(isOfficeRuntimeMessage(menus([], [present]))).toBe(true);
    for (const bad of [
      { ...present, fullscreen: 'yes' },
      {
        ...present,
        items: [{ id: 'x', kind: 'item', label: 'X', popup: 'window' }],
      },
      { ...present, items: 'none' },
    ])
      expect(isOfficeRuntimeMessage(menus([], [bad]))).toBe(false);
  });

  it('accepts a show starting or ending and a request for the presenter window', () => {
    const message = (fields: Record<string, unknown>) => ({
      revision: 1,
      version: OFFICE_PROTOCOL_VERSION,
      ...fields,
    });
    expect(
      isOfficeRuntimeMessage(message({ presenting: true, type: 'presenting' }))
    ).toBe(true);
    expect(
      isOfficeRuntimeMessage(
        message({ id: 'view.presenterView', type: 'open-presenter' })
      )
    ).toBe(true);
    expect(
      isOfficeRuntimeMessage(message({ presenting: 'yes', type: 'presenting' }))
    ).toBe(false);
    expect(isOfficeRuntimeMessage(message({ type: 'open-presenter' }))).toBe(
      false
    );
  });

  // Co-editors' cursors (Epo 2026-10-20): the frame's own and the peers Capy
  // sends, each within the bounds, in one of the three formats' shapes.
  it('carries cursors both ways within their bounds', () => {
    const docx = { anchor: [1, 2], head: [3], story: 'body' };
    const xlsx = {
      anchor: { col: 0, row: 1 },
      head: { col: 2, row: 3 },
      sheet: 'Sheet1',
    };
    const pptx = { shapeId: 'sp1', slideId: 's1' };
    const cursor = (value: unknown) => ({
      cursor: value,
      revision: 1,
      type: 'cursor',
      version: OFFICE_PROTOCOL_VERSION,
    });
    for (const value of [docx, xlsx, pptx, { slideId: 's1' }, null])
      expect(isOfficeRuntimeMessage(cursor(value))).toBe(true);
    for (const value of [
      { ...docx, anchor: [256] },
      { ...docx, head: new Array(1025).fill(0) },
      { ...xlsx, head: { col: -1, row: 0 } },
      { slideId: 'x'.repeat(1025) },
      {},
    ])
      expect(isOfficeRuntimeMessage(cursor(value))).toBe(false);
    const peers = (list: unknown[]) => ({
      peers: list,
      type: 'peers',
      version: OFFICE_PROTOCOL_VERSION,
    });
    expect(
      isOfficeHostMessage(peers([{ clientId: 7, cursor: pptx, name: 'Bea' }]))
    ).toBe(true);
    expect(
      isOfficeHostMessage(peers([{ clientId: 7, cursor: pptx, name: 1 }]))
    ).toBe(false);
    expect(
      isOfficeHostMessage(
        peers(new Array(257).fill({ clientId: 7, cursor: pptx, name: 'Bea' }))
      )
    ).toBe(false);
  });
  // Input in the frame reaches Capy's idle close only this way (review B1).
  it('accepts input reported from the frame', () => {
    expect(
      isOfficeRuntimeMessage({
        type: 'activity',
        version: OFFICE_PROTOCOL_VERSION,
      })
    ).toBe(true);
    expect(isOfficeRuntimeMessage({ type: 'activity', version: 1 })).toBe(
      false
    );
  });

  it("accepts the bottom chrome's height, never negative", () => {
    const inset = (value: unknown) =>
      isOfficeRuntimeMessage({
        inset: value,
        revision: 1,
        type: 'bottom-inset',
        version: OFFICE_PROTOCOL_VERSION,
      });
    expect(inset(0)).toBe(true);
    expect(inset(83.5)).toBe(true);
    expect(inset(-1)).toBe(false);
    expect(inset(Number.NaN)).toBe(false);
    expect(inset(Number.POSITIVE_INFINITY)).toBe(false);
    // Finite but taller than any frame: the host clamps it (useOfficeRuntime).
    expect(inset(1e9)).toBe(true);
    expect(inset('34')).toBe(false);
  });

  it('carries a zoom level or fit both ways, for the next frame of an open file', () => {
    const load = {
      bytes: new ArrayBuffer(4),
      canEdit: true,
      fileName: 'deck.pptx',
      format: 'pptx' as const,
      mode: 'view' as const,
      revision: 1,
      type: 'load' as const,
      version: OFFICE_PROTOCOL_VERSION,
    };
    const zoom = (value: unknown) => ({
      revision: 1,
      type: 'zoom',
      version: OFFICE_PROTOCOL_VERSION,
      zoom: value,
    });
    for (const value of [1.5, 0.25, 4, 'fit']) {
      expect(isOfficeHostMessage({ ...load, zoom: value })).toBe(true);
      expect(isOfficeRuntimeMessage(zoom(value))).toBe(true);
    }
    expect(isOfficeHostMessage(load)).toBe(true);
    for (const value of [
      0,
      -1,
      0.2,
      4.5,
      1e9,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      '150%',
      undefined,
    ]) {
      expect(isOfficeHostMessage({ ...load, zoom: value ?? null })).toBe(false);
      expect(isOfficeRuntimeMessage(zoom(value))).toBe(false);
    }
  });

  it('accepts rendered pages as PNG bytes with their size', () => {
    const rendered = (pages: unknown[]) => ({
      id: 'r1',
      pages,
      revision: 1,
      truncated: false,
      type: 'rendered',
      version: OFFICE_PROTOCOL_VERSION,
    });
    const page = { bytes: new ArrayBuffer(8), height: 1056, width: 816 };
    expect(isOfficeRuntimeMessage(rendered([page, page]))).toBe(true);
    expect(isOfficeRuntimeMessage(rendered([{ ...page, width: -1 }]))).toBe(
      false
    );
    expect(isOfficeRuntimeMessage(rendered([{ ...page, bytes: 'png' }]))).toBe(
      false
    );
    // A refusal is a notice, not the runtime's error.
    const notice = (value: unknown) => ({
      notice: value,
      revision: 1,
      type: 'notice',
      version: OFFICE_PROTOCOL_VERSION,
    });
    for (const value of [
      'equation-text',
      'image-too-large',
      'image-type',
      'edit-too-large',
      'copy-too-large',
      'copy-failed',
    ])
      expect(isOfficeRuntimeMessage(notice(value))).toBe(true);
    expect(isOfficeRuntimeMessage(notice('anything'))).toBe(false);
    // An XLSX face that failed is reported, not shown (Q710 C).
    expect(
      isOfficeRuntimeMessage({
        family: 'Calibri',
        message: 'The bundled face has 0 bytes',
        revision: 1,
        type: 'font-failed',
        version: OFFICE_PROTOCOL_VERSION,
      })
    ).toBe(true);
    // A failed render is its own reply, not the runtime's error.
    expect(
      isOfficeRuntimeMessage({
        id: 'r1',
        revision: 1,
        type: 'render-failed',
        version: OFFICE_PROTOCOL_VERSION,
      })
    ).toBe(true);
  });

  it('accepts a DOCX ready with or without valid timings', () => {
    const ready = (timings?: unknown) => ({
      analysis: { format: 'docx', pageCount: 3 },
      revision: 1,
      timings,
      type: 'ready',
      version: OFFICE_PROTOCOL_VERSION,
    });
    expect(isOfficeRuntimeMessage(ready())).toBe(true);
    expect(isOfficeRuntimeMessage(ready({ loadMs: 120, paintMs: 840 }))).toBe(
      true
    );
    expect(isOfficeRuntimeMessage(ready({ loadMs: 120 }))).toBe(false);
    expect(isOfficeRuntimeMessage(ready({ loadMs: -1, paintMs: 840 }))).toBe(
      false
    );
  });

  it("accepts DOCX View's first paint with its timings", () => {
    expect(
      isOfficeRuntimeMessage({
        analysis: { format: 'docx', pageCount: 481 },
        revision: 1,
        timings: { loadMs: 120, paintMs: 640 },
        type: 'painted',
        version: OFFICE_PROTOCOL_VERSION,
      })
    ).toBe(true);
  });

  it('tells a runtime from another protocol version apart from a malformed message', () => {
    expect(isOutdatedOfficeRuntime({ type: 'initialized', version: 5 })).toBe(
      true
    );
    expect(
      isOutdatedOfficeRuntime({
        type: 'initialized',
        version: OFFICE_PROTOCOL_VERSION,
      })
    ).toBe(false);
    expect(isOutdatedOfficeRuntime({ type: 'ready', version: 5 })).toBe(false);
    expect(isOutdatedOfficeRuntime('initialized')).toBe(false);
  });

  it('rejects capability updates without a boolean permission', () => {
    expect(
      isOfficeHostMessage({
        canEdit: 'true',
        type: 'set-capabilities',
        version: OFFICE_PROTOCOL_VERSION,
      })
    ).toBe(false);
  });

  it('requires every runtime event to identify its loaded revision', () => {
    expect(
      isOfficeRuntimeMessage({
        dirty: true,
        revision: 2,
        type: 'dirty',
        version: OFFICE_PROTOCOL_VERSION,
      })
    ).toBe(true);
    expect(
      isOfficeRuntimeMessage({
        dirty: true,
        type: 'dirty',
        version: OFFICE_PROTOCOL_VERSION,
      })
    ).toBe(false);
  });

  it('rejects malformed data from the isolated runtime', () => {
    expect(
      isOfficeRuntimeMessage({
        analysis: { format: 'docx', pageCount: Number.POSITIVE_INFINITY },
        revision: 2,
        type: 'ready',
        version: OFFICE_PROTOCOL_VERSION,
      })
    ).toBe(false);
    expect(
      isOfficeRuntimeMessage({
        bytes: 'not an ArrayBuffer',
        revision: 2,
        type: 'save',
        version: OFFICE_PROTOCOL_VERSION,
      })
    ).toBe(false);
    expect(
      isOfficeRuntimeMessage({
        dirty: false,
        revision: 2,
        type: 'dirty',
        version: OFFICE_PROTOCOL_VERSION,
      })
    ).toBe(true);
  });
});

describe('office save fencing', () => {
  const fileA = { id: 'file-a' };
  const fileB = { id: 'file-b' };

  it('keeps the editor mounted across metadata and link refetches', () => {
    expect(officeRuntimeKey(fileA, 1)).not.toBe(officeRuntimeKey(fileB, 1));
    expect(officeRuntimeKey(fileA, 1)).toBe(officeRuntimeKey(fileA, 2));
    // A refreshed presigned URL must not remount the runtime.
    const relinked = { ...fileA, url: 'https://blob.test/file-a?sig=2' };
    expect(officeRuntimeKey(relinked, 1)).toBe(officeRuntimeKey(fileA, 1));
  });

  it.each(['ready', 'mode', 'dirty', 'error', 'save'])(
    'rejects a late revision-one %s event after revision two loads',
    () => {
      expect(isCurrentOfficeRuntimeMessage(1, 2)).toBe(false);
      expect(isCurrentOfficeRuntimeMessage(2, 2)).toBe(true);
    }
  );
});

describe('source collaboration bridge', () => {
  it('requires epochs and request identities for replica updates and flush receipts', () => {
    const update = {
      bytes: new ArrayBuffer(2),
      epoch: 4,
      type: 'update',
      version: OFFICE_PROTOCOL_VERSION,
    };
    expect(isOfficeHostMessage(update)).toBe(true);
    expect(isOfficeHostMessage({ ...update, epoch: -1 })).toBe(false);
    // The runtime says whether its edit may change the list-card capture.
    expect(isOfficeRuntimeMessage({ ...update, revision: 2 })).toBe(false);
    expect(
      isOfficeRuntimeMessage({ ...update, capture: false, revision: 2 })
    ).toBe(true);
    expect(
      isOfficeRuntimeMessage({ ...update, revision: 2, type: 'flushed' })
    ).toBe(false);
    expect(
      isOfficeRuntimeMessage({
        ...update,
        id: 'checkpoint-1',
        revision: 2,
        type: 'flushed',
      })
    ).toBe(true);
    expect(
      isOfficeRuntimeMessage({
        type: 'initialized',
        version: OFFICE_PROTOCOL_VERSION,
      })
    ).toBe(true);
  });
});

// A room swap's reader place crosses frames by content (Epo 2026-10-22):
// a DOCX paragraph, an XLSX sheet id and cells, a PPTX slide.
it('accepts a reader place in each format and nothing else', () => {
  const docx = {
    format: 'docx',
    scrollTop: 3280,
    selection: {
      anchor: { offset: 0, paraId: '1A2B3C4D', story: 'body' },
      head: { offset: 4, paraId: '1A2B3C4D', story: 'body' },
    },
    top: { line: null, offset: -12.5, paraId: '5E6F7A8B' },
  };
  const xlsx = {
    anchor: { col: 2, row: 7 },
    format: 'xlsx',
    head: { col: 4, row: 9 },
    sheet: 'sheet-2',
  };
  const pptx = { format: 'pptx', slide: 3 };
  for (const position of [docx, xlsx, pptx])
    expect(isOfficePosition(position)).toBe(true);
  for (const position of [
    { ...docx, scrollTop: -1 },
    { ...docx, top: { line: 1.5, offset: 0, paraId: 'A' } },
    { ...xlsx, anchor: { col: -1, row: 0 } },
    { ...xlsx, sheet: 7 },
    { ...pptx, slide: 0.5 },
    { format: 'vsdx', page: 1 },
  ])
    expect(isOfficePosition(position)).toBe(false);
  expect(
    isOfficeHostMessage({
      id: 'p1',
      position: xlsx,
      type: 'set-position',
      version: OFFICE_PROTOCOL_VERSION,
    })
  ).toBe(true);
});

// Q608 A, Office protocol 15: View says where its reader is too, naming an
// XLSX sheet by name, and every place carries its frame's zoom.
it("accepts View's reader place by sheet name and a place's zoom", () => {
  expect(OFFICE_PROTOCOL_VERSION).toBe(17);
  const view = {
    anchor: { col: 1, row: 3 },
    format: 'xlsx',
    head: { col: 1, row: 3 },
    sheetName: 'Summary',
    zoom: 1.5,
  };
  expect(isOfficePosition(view)).toBe(true);
  expect(isOfficePosition({ format: 'pptx', slide: 2, zoom: 'fit' })).toBe(
    true
  );
  expect(
    isOfficeRuntimeMessage({
      id: 'p1',
      position: view,
      revision: 1,
      type: 'position',
      version: OFFICE_PROTOCOL_VERSION,
    })
  ).toBe(true);
});

it('accepts bounded citation changes without a document reload', () => {
  const message = {
    citation: { page: 2, quote: 'Source passage about wetlands' },
    type: 'set-citation',
    version: OFFICE_PROTOCOL_VERSION,
  };
  expect(isOfficeHostMessage(message)).toBe(true);
  expect(isOfficeHostMessage({ ...message, citation: null })).toBe(true);
  expect(
    isOfficeHostMessage({ ...message, citation: { quote: 'x'.repeat(4001) } })
  ).toBe(false);
  expect(
    isOfficeHostMessage({ ...message, citation: { page: -1, quote: 'text' } })
  ).toBe(false);
});

// After collaboration-ready the host sends only what the replica lacks: a room
// above the engines' 64 MiB per-update cap is never sent back as one update.
it('answers a ready replica with only what it lacks', () => {
  const host = new Y.Doc();
  host.getText('room').insert(0, 'x'.repeat(100_000));
  const replica = new Y.Doc();
  const replicaState = Y.encodeStateAsUpdate(host); // the load's initial update
  Y.applyUpdate(replica, replicaState);
  host.getText('room').insert(0, 'late');
  const catchUp = replicaCatchUp(host, replicaState);
  expect(catchUp.byteLength).toBeLessThan(100);
  Y.applyUpdate(replica, catchUp);
  expect(replica.getText('room').toString()).toBe(
    host.getText('room').toString()
  );
});
