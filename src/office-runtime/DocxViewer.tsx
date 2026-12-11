import {
  createCanvasImageResolver,
  rasterizeDisplayPage,
} from '@betteroffice/docx/layout/render';
import {
  DOCX_PAGES_PRESENTED_EVENT,
  DocxDisplayListViewer,
} from '@betteroffice/docx-react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type {
  OfficeAnalysis,
  OfficeCitation,
  OfficeLocale,
  OfficeRenderedPage,
  OfficeZoom,
} from '@/features/files/officeProtocol';
import { m } from '@/i18n';
import { officeMark, officeMarkAt } from '@/lib/officeMarks';
import {
  CITATION_FILL,
  type DocxCitationPage,
  docxCitation,
  docxCitationPage,
} from './citations';
import type {
  DocxViewerWorkerResponse,
  DocxViewport,
} from './DocxViewer.worker';
import { docxT, downloadMenu, printItem } from './docxMenus';
import {
  DocxPage,
  idleSlices,
  loadPacking,
  type PageSize,
  packDocxPages,
} from './docxPages';
import { textLayerSelection, topParagraph } from './docxPlace';
import { dropDocxViewerWorker, takeDocxViewerWorker } from './docxViewerWorker';
import { decodeKept, encodeKept } from './keptPages';
import {
  type KeptOfficeFace,
  type OfficeFace,
  registerKeptFaces,
  registerOfficeFaces,
  registerSlicedFaces,
  type SlicedOfficeFace,
} from './officeFonts';
import {
  canvasPage,
  type OfficeMenuReporter,
  type OfficePositioner,
  type OfficeRenderer,
  type OfficeThumbnailer,
} from './runtimeMenus';
import { rasterThumbnail } from './thumbnail';
import { readViewToggle, writeViewToggle } from './viewToggles';

const ZOOMS = [50, 75, 90, 100, 125, 150, 200];
/** Each side of the reading layout's column, Capy's phone gutter. */
const READING_PADDING = 16;
/** A frame narrower than this (a phone, or a narrow panel beside others)
 * reads the reflowed column. */
const READING_BELOW_PX = 768;
/** Quiet time after a resize before the reading layout follows it. */
const RESIZE_SETTLE_MS = 200;

type Reading = { padding: number; width: number };

type Pages = { pages: DocxPage[] };

type Layout = {
  displayList: Pages;
  faces: OfficeFace[];
  marks: Record<string, number>;
  sliced: SlicedOfficeFace[];
};

/** What a DOCX View keeps on the device (Q792 A): every page of a finished
 * layout, packed (its parts, in order), the whole faces it painted with by
 * name (they load again from the HTTP cache, Q886 A) and its sliced faces
 * (their outlines follow the pages' parts). Drawn only in its own layout:
 * pages, or the reading column `reading` wide (Q888 A). */
type KeptDocx = {
  faces: KeptOfficeFace[];
  pages: PageSize[];
  reading: number | null;
  sliced: Omit<SlicedOfficeFace, 'bytes'>[];
};

function keptRecord(layout: Layout, reading: number | null) {
  const { pages } = layout.displayList;
  return encodeKept(
    {
      faces: layout.faces.map(({ face, family }) => ({ face, family })),
      pages: pages.map(({ height, pageIndex, width }) => ({
        height,
        pageIndex,
        width,
      })),
      reading,
      sliced: layout.sliced.map(({ families, id }) => ({ families, id })),
    } satisfies KeptDocx,
    [
      ...pages.map((page) => page.packedBytes),
      ...layout.sliced.map(({ bytes }) => new Uint8Array(bytes)),
    ]
  );
}

/** Kept pages ready to show, with what deletes their sliced faces; a page
 * failing to unpack later, wherever it is drawn, calls `broken`. */
async function showKept(
  { meta, parts }: { meta: KeptDocx; parts: Uint8Array<ArrayBuffer>[] },
  broken: () => void
) {
  await loadPacking();
  // A record whose first page does not unpack fails here, before it shows.
  new DocxPage(meta.pages[0], parts[0]).decode();
  const pages = meta.pages.map(
    (size, index) => new DocxPage(size, parts[index], broken)
  );
  await registerKeptFaces(meta.faces);
  const release = await registerSlicedFaces(
    meta.sliced.map((face, index) => ({
      ...face,
      bytes: parts[pages.length + index].slice().buffer,
    }))
  );
  return { pages, release };
}

/** The pages so far with the widest page of the document, and what this
 * batch paints with that none before did. */
type Arrival = {
  faces: OfficeFace[];
  pages: DocxPage[];
  sliced: SlicedOfficeFace[];
  width: number;
};

/** Lays `bytes` out in a viewer worker of its own, as pages or, with
 * `reading`, as one column that wide, the pages `viewport` shows first, or
 * with `whole` every page before any (Q823 A). Each batch of pages goes to
 * `onPages` as it comes; the promise resolves with the whole layout. The
 * worker goes as soon as it is done, so the parser and engine memory are
 * released during ordinary reading. Once every page is in, each is packed
 * (its JSON deflated) at idle time until the layout is cancelled (Q864 A),
 * and then the layout goes to `onPacked`. */
function layOut(
  bytes: Uint8Array,
  reading: Reading | null,
  viewport: DocxViewport,
  whole: boolean,
  onPages?: (arrival: Arrival) => void,
  onPacked?: (layout: Layout) => void
) {
  let cancel = () => {};
  const promise = new Promise<Layout>((resolve, reject) => {
    // Made at boot when the frame was opened for a DOCX view.
    const worker = takeDocxViewerWorker((message) => {
      stop();
      reject(new Error(message));
    });
    let stopped = false;
    const stop = () => {
      if (stopped) return;
      stopped = true;
      worker.terminate();
    };
    let stopPacking = () => {};
    // A print waiting for the whole layout fails rather than waits on.
    cancel = () => {
      stopPacking();
      stop();
      reject(new Error('The DOCX layout was cancelled'));
    };
    const pages: DocxPage[] = [];
    const faces: OfficeFace[] = [];
    const sliced = new Map<string, SlicedOfficeFace>();
    worker.onmessage = ({ data }: MessageEvent<DocxViewerWorkerResponse>) => {
      if (data.type === 'pages') {
        for (const page of data.pages)
          pages[page.pageIndex] = new DocxPage(page);
        faces.push(...data.faces);
        const changed = data.sliced.map(({ bytes, families, id }) => {
          // Only grown outlines come with bytes.
          const face = { bytes: bytes ?? sliced.get(id)!.bytes, families, id };
          sliced.set(id, face);
          return face;
        });
        onPages?.({
          faces: data.faces,
          pages: [...pages],
          sliced: changed,
          width: data.width,
        });
        return;
      }
      stop();
      if (data.type === 'error') {
        reject(new Error(data.message));
        return;
      }
      // Far pages build their screen-reader copies from the pages as they
      // come; once every page is in, each is packed.
      const layout = {
        displayList: { pages },
        faces,
        marks: data.marks,
        sliced: [...sliced.values()],
      };
      stopPacking = packDocxPages(pages, () => onPacked?.(layout));
      resolve(layout);
    };
    const transferable = bytes.slice().buffer;
    worker.postMessage({ bytes: transferable, reading, viewport, whole }, [
      transferable,
    ]);
  });
  return { cancel: () => cancel(), promise };
}

/** The frame's size: the first pages it shows are built first. */
function frameViewport(zoom: number | 'fit'): DocxViewport {
  const { clientHeight: height, clientWidth: width } = document.documentElement;
  return { height, width, zoom };
}

/** The frame's width, following resizes once they settle. */
function useFrameWidth() {
  const [width, setWidth] = useState(
    () => document.documentElement.clientWidth
  );
  useEffect(() => {
    let timer = 0;
    const resized = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(
        () => setWidth(document.documentElement.clientWidth),
        RESIZE_SETTLE_MS
      );
    };
    window.addEventListener('resize', resized);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('resize', resized);
    };
  }, []);
  return width;
}

export function DocxViewer({
  bytes,
  citation,
  compact,
  initialZoom = 1,
  kept,
  locale,
  onAnalysis,
  onDropKept,
  onError,
  onKeep,
  onMenus,
  onPainted,
  onPositioner,
  onRenderer,
  onThumbnailer,
  onZoomChange,
}: {
  bytes: Uint8Array;
  citation: OfficeCitation | null;
  /** Below md: a pinch zooms the pages. */
  compact: boolean;
  /** 1 = 100%, or 'fit' to the pane: where the file was last shown. */
  initialZoom?: OfficeZoom;
  /** What a View of these bytes kept on this device (Q792 A). */
  kept?: ArrayBuffer;
  locale: OfficeLocale;
  /** Every page is in and the first are painted. */
  onAnalysis: (analysis: OfficeAnalysis) => void;
  /** The kept pages failed to unpack: the host deletes them (Q892 A). */
  onDropKept: () => void;
  onError: (error: Error) => void;
  /** A layout of the viewer's own is done and packed: the record to keep.
   * Without it, when the host keeps nothing, no record is made (Q894 A). */
  onKeep?: (record: ArrayBuffer) => void;
  onMenus: OfficeMenuReporter;
  /** The first pages are painted, before the rest are in, then again as
   * more come: the page count so far. */
  onPainted: (analysis: OfficeAnalysis) => void;
  onPositioner: (positioner: OfficePositioner | null) => void;
  onRenderer: (renderer: OfficeRenderer | null) => void;
  /** Page 1 for the list cards, when an open finds the card needed; none in
   * the reading layout, whose column is not a page. */
  onThumbnailer: (thumbnailer: OfficeThumbnailer | null) => void;
  onZoomChange: (zoom: OfficeZoom) => void;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  // The layout shown: its pages so far (more come as they are laid out),
  // whether all are in, the widest page of the document, the whole layout's
  // promise and what deletes the sliced faces registered for it (one
  // function per layout).
  const [shown, setShown] = useState<{
    complete: boolean;
    displayList: Pages;
    id: number;
    release: () => void;
    whole: Promise<Pages>;
    width: number;
  } | null>(null);
  const displayList = shown?.displayList ?? null;
  const release = shown?.release;
  useEffect(() => release, [release]);
  // In percent, as the menu lists it, or 'fit' until a level is picked.
  const [zoom, setZoom] = useState<number | 'fit'>(() =>
    initialZoom === 'fit' ? 'fit' : Math.round(initialZoom * 100)
  );
  // The level a new layout opens at, for the pages it builds first.
  const zoomRef = useRef(zoom);
  useEffect(() => {
    zoomRef.current = zoom;
  }, [zoom]);
  useEffect(
    () => onZoomChange(zoom === 'fit' ? 'fit' : zoom / 100),
    [onZoomChange, zoom]
  );
  // Whether this file opened from a citation, for the layouts it starts.
  const citedRef = useRef(citation);
  useEffect(() => {
    citedRef.current = citation;
  }, [citation]);
  // A cited open reads each page for its quote as it comes, while the worker
  // still builds, so the search decodes no page at the end (Q864 A).
  const quotedRef = useRef(new Map<DocxPage, DocxCitationPage>());
  // View › Page layout, one choice per person for every DOCX file.
  const [pageLayout, setPageLayout] = useState(() =>
    readViewToggle('docxPageLayout')
  );
  // A narrow frame reads the text reflowed to its width, unless View › Page
  // layout is ticked.
  const frameWidth = useFrameWidth();
  const narrow = frameWidth < READING_BELOW_PX;
  const reading = narrow && !pageLayout;
  const readingWidth = reading ? frameWidth : 0;

  const showing = shown !== null;
  const complete = shown?.complete ?? false;

  // View mode offers what works here: Download and Print, and the zoom.
  useEffect(() => {
    if (!showing) return;
    const t = docxT(locale);
    onMenus({
      menus: [
        {
          id: 'file',
          items: [downloadMenu(locale), printItem(locale)],
          label: t('toolbar.file'),
        },
        {
          id: 'view',
          items: [
            // The reading layout is laid out at 100% for the frame's width.
            ...(reading
              ? []
              : [
                  {
                    icon: 'zoomIn' as const,
                    id: 'zoom',
                    items: ZOOMS.map((value) => ({
                      checked: value === zoom,
                      edits: false,
                      id: `zoom:${value}`,
                      kind: 'item' as const,
                      label: `${value}%`,
                    })),
                    kind: 'submenu' as const,
                    label: t('hostMenus.zoom'),
                  },
                ]),
            ...(narrow
              ? [
                  {
                    checked: !reading,
                    edits: false,
                    id: 'pageLayout',
                    kind: 'item' as const,
                    label: m.files_office_docx_page_layout(),
                  },
                ]
              : []),
          ],
          label: t('hostMenus.view'),
        },
      ],
      run: (id) => {
        const [command, value] = id.split(':');
        if (command === 'zoom') setZoom(Number(value));
        if (command === 'pageLayout') {
          writeViewToggle('docxPageLayout', !pageLayout);
          setPageLayout(!pageLayout);
        }
      },
    });
    return () => onMenus(null);
  }, [locale, narrow, onMenus, pageLayout, reading, showing, zoom]);

  const whole = shown?.whole;
  useEffect(() => {
    if (!whole) return;
    const resolveImage = createCanvasImageResolver();
    onRenderer(async (kind) => {
      if (kind !== 'print') throw new Error('Nothing to render');
      // A print waits for every page; the reading layout is one column, so
      // a print takes the pages.
      let printed = await whole;
      let release = () => {};
      if (reading) {
        const job = layOut(bytes, null, frameViewport(1), true);
        const layout = await job.promise;
        // Its pages go with the print: none is deflated.
        job.cancel();
        await registerOfficeFaces(layout.faces);
        release = await registerSlicedFaces(layout.sliced);
        printed = layout.displayList;
      }
      // One page decoded, drawn, encoded and released at a time, as
      // pptxRender does; a page that cannot be drawn fails the print.
      const pages: OfficeRenderedPage[] = [];
      try {
        for (const page of printed.pages) {
          const canvas = await rasterizeDisplayPage(page.decode(), {
            resolveImage,
          });
          try {
            pages.push(await canvasPage(canvas, page.width, page.height));
          } finally {
            canvas.width = 0;
            canvas.height = 0;
          }
        }
      } finally {
        release();
      }
      return pages;
    });
    return () => onRenderer(null);
  }, [bytes, onRenderer, reading, whole]);
  useEffect(() => {
    if (!whole || reading) return;
    const resolveImage = createCanvasImageResolver();
    onThumbnailer(async () => {
      const page = (await whole).pages[0];
      if (!page) return null;
      const canvas = await rasterizeDisplayPage(page.decode(), {
        resolveImage,
      });
      try {
        return await rasterThumbnail(canvas, page.width, page.height);
      } finally {
        canvas.width = 0;
        canvas.height = 0;
      }
    });
    return () => onThumbnailer(null);
  }, [onThumbnailer, reading, whole]);

  // The open's stage marks belong to the first layout of these bytes, not to
  // a reading layout following a resize.
  const markedRef = useRef<Uint8Array | null>(null);
  const layoutsRef = useRef(0);
  // The open's kept record until a layout shows: later layouts (a resize, a
  // Page layout toggle) are the viewer's own.
  const keptRef = useRef(kept);
  const onKeepRef = useRef(onKeep);
  onKeepRef.current = onKeep;
  const onDropKeptRef = useRef(onDropKept);
  onDropKeptRef.current = onDropKept;
  // Kept pages that failed to unpack lay the file out again, as a resize
  // does (Q892 A).
  const [relayouts, setRelayouts] = useState(0);
  useEffect(() => {
    // The reading layout waits for the frame's width.
    if (reading && !readingWidth) return;
    const id = ++layoutsRef.current;
    const column = reading ? readingWidth : null;
    let cancelled = false;
    let showed = false;
    // This layout's sliced faces by id, registered as their pages arrive and
    // deleted together once another layout is shown or the viewer goes.
    const registered = new Map<string, () => void>();
    let released = false;
    const release = () => {
      released = true;
      for (const drop of registered.values()) drop();
      registered.clear();
    };
    const show = (
      pages: DocxPage[],
      width: number,
      whole: Promise<Pages>,
      complete: boolean
    ) => {
      keptRef.current = undefined;
      showed = true;
      setShown({ complete, displayList: { pages }, id, release, whole, width });
    };
    let job = { cancel: () => {} };
    const layOutNow = () => {
      // Each batch shows once its faces are registered, in order.
      let arrived = Promise.resolve();
      const layout = layOut(
        bytes,
        column === null ? null : { padding: READING_PADDING, width: column },
        frameViewport(
          column === null
            ? zoomRef.current === 'fit'
              ? 'fit'
              : zoomRef.current / 100
            : 1
        ),
        // A cited open waits for every page, so it lays them all out first.
        citedRef.current !== null,
        ({ faces, pages, sliced, width }) => {
          if (citedRef.current)
            for (const page of pages)
              if (!quotedRef.current.has(page))
                quotedRef.current.set(page, docxCitationPage(page.decode()));
          arrived = arrived.then(async () => {
            // Paint with the faces the worker measured, under their Office
            // names, from the bytes it fetched.
            if (!showed) officeMark('fonts:start', { faces: faces.length });
            // Once the first pages show, later batches load their faces off
            // the main thread, which then paints the first pages unheld.
            const source = { offThread: showed };
            await registerOfficeFaces(faces, source);
            for (const face of sliced) {
              const drop = await registerSlicedFaces([face], source);
              if (released) drop();
              else {
                // The face's earlier FontFaces go once the new ones paint.
                registered.get(face.id)?.();
                registered.set(face.id, drop);
              }
            }
            if (cancelled) return;
            if (!showed) officeMark('fonts:end');
            show(pages, width, whole, false);
          });
          // Awaited by `whole`, which reports a failure.
          arrived.catch(() => {});
        },
        // Packed, the layout is what the host keeps for these bytes; when
        // it keeps nothing, no record is made (Q894 A).
        (done) => {
          const keep = onKeepRef.current;
          if (!keep || cancelled) return;
          const record = keptRecord(done, column);
          if (record) keep(record);
        }
      );
      job = layout;
      const whole = layout.promise.then(async ({ displayList, marks }) => {
        await arrived;
        if (markedRef.current !== bytes) {
          markedRef.current = bytes;
          for (const [stage, epoch] of Object.entries(marks))
            officeMarkAt(stage, epoch);
        }
        return displayList;
      });
      void whole
        .then(() => {
          if (!cancelled)
            setShown((current) =>
              current?.id === id ? { ...current, complete: true } : current
            );
        })
        .catch((value: unknown) => {
          if (cancelled) return;
          // A failed open finds no quote.
          quotedRef.current.clear();
          onError(value instanceof Error ? value : new Error(String(value)));
        });
    };
    // Pages this device kept for these bytes in this layout show without one
    // (Q792 A). A record that fails to show, or a page of it that fails to
    // unpack later, is deleted and the file laid out (Q885 A, Q892 A).
    // Once per record: its other pages failing too start no other layout.
    let dropped = false;
    const dropRecord = () => {
      if (dropped) return false;
      dropped = true;
      onDropKeptRef.current();
      return true;
    };
    const record = decodeKept<KeptDocx>(keptRef.current);
    if (record?.meta.reading === column)
      void showKept(record, () =>
        // Called while a page is drawn: the new layout starts after it.
        queueMicrotask(() => {
          if (dropRecord()) setRelayouts((count) => count + 1);
        })
      ).then(
        ({ pages, release: drop }) => {
          if (cancelled) return drop();
          registered.set('', drop);
          officeMark('kept', { pages: pages.length });
          const displayList = { pages };
          show(
            pages,
            Math.max(...pages.map((page) => page.width)),
            Promise.resolve(displayList),
            true
          );
          // No layout runs: the warm worker goes.
          dropDocxViewerWorker();
        },
        () => {
          if (cancelled) return;
          keptRef.current = undefined;
          dropRecord();
          layOutNow();
        }
      );
    else layOutNow();
    return () => {
      cancelled = true;
      job.cancel();
      quotedRef.current.clear();
      // A layout never shown deletes its faces now; one shown keeps them
      // while its pages stay, until the next is shown.
      if (!showed) release();
    };
  }, [bytes, onError, reading, readingWidth, relayouts]);

  // Where the reader is, for the editor after View (Q608 A): the scroll
  // offset, the body paragraph at the top and the text layer's selection.
  const pagesRef = useRef<readonly DocxPage[]>([]);
  pagesRef.current = displayList?.pages ?? [];
  useEffect(() => {
    onPositioner({
      read: () => {
        const area = hostRef.current;
        if (!area) return null;
        return {
          format: 'docx',
          scrollTop: Math.round(area.scrollTop),
          selection: textLayerSelection(
            area.ownerDocument.getSelection(),
            pagesRef.current
          ),
          top: topParagraph(area),
        };
      },
    });
    return () => onPositioner(null);
  }, [onPositioner]);

  // The layout whose first pages have been presented: a fitted first open
  // settles its level after the commit that mounts them.
  const [paintedId, setPaintedId] = useState(0);
  const layoutId = shown?.id ?? 0;
  const painted = layoutId !== 0 && paintedId === layoutId;
  useLayoutEffect(() => {
    const host = hostRef.current;
    if (!layoutId || !host) return;
    const presented = () => setPaintedId(layoutId);
    host.addEventListener(DOCX_PAGES_PRESENTED_EVENT, presented, {
      once: true,
    });
    return () =>
      host.removeEventListener(DOCX_PAGES_PRESENTED_EVENT, presented);
  }, [layoutId]);

  // The first pages are painted, and the page count grows as more come;
  // ready once every page is in. A file opened from a citation sends no
  // early paint: the host keeps its skeleton until every page is in and the
  // quote is found (Q802 B).
  const pagesSoFar = displayList?.pages.length ?? 0;
  useEffect(() => {
    if (painted && !citedRef.current)
      onPainted({ format: 'docx', pageCount: pagesSoFar });
  }, [onPainted, pagesSoFar, painted]);
  const pageCount = complete ? (displayList?.pages.length ?? 0) : 0;
  useEffect(() => {
    if (painted && complete) onAnalysis({ format: 'docx', pageCount });
  }, [complete, onAnalysis, pageCount, painted]);

  // A citation waits for every page: its quote must be unique in the file.
  const citedList = complete && painted ? displayList : null;
  useLayoutEffect(() => {
    const viewer = hostRef.current;
    if (!citedList || !viewer) return;
    const quoted = quotedRef.current;
    // With no citation, no page is read.
    if (!citation) {
      quoted.clear();
      return;
    }
    const overlays: HTMLDivElement[] = [];
    const highlight = (pages: DocxCitationPage[]) => {
      quoted.clear();
      const match = docxCitation(pages, citation);
      for (const rect of match?.rects ?? []) {
        const canvas = viewer.querySelector<HTMLCanvasElement>(
          `canvas[data-page-index="${rect.page}"]`
        );
        const host = canvas?.parentElement;
        if (!canvas || !host) continue;
        const page = citedList.pages.find(
          (page) => page.pageIndex === rect.page
        );
        if (!page) continue;
        // In percent of the page, so it follows every zoom, re-fit and pinch.
        const percent = (value: number, of: number) => `${(value / of) * 100}%`;
        const overlay = document.createElement('div');
        overlay.dataset.citationHighlight = 'true';
        overlay.setAttribute('aria-hidden', 'true');
        Object.assign(overlay.style, {
          background: CITATION_FILL,
          height: percent(rect.h, page.height),
          left: percent(rect.x, page.width),
          pointerEvents: 'none',
          position: 'absolute',
          top: percent(rect.y, page.height),
          width: percent(rect.w, page.width),
        });
        host.append(overlay);
        overlays.push(overlay);
      }
      overlays[0]?.scrollIntoView({ block: 'center' });
    };
    let stop = () => {};
    // A cited open read each page for its quote as it came.
    if (citedList.pages.every((page) => quoted.has(page)))
      highlight(citedList.pages.map((page) => quoted.get(page)!));
    else {
      // A citation changed in an open file: its pages are decoded and read at
      // idle time, and the quote is highlighted once all are (Q868 A); a newer
      // or cleared citation stops the search.
      const read: DocxCitationPage[] = [];
      stop = idleSlices(
        citedList.pages,
        (page) =>
          read.push(quoted.get(page) ?? docxCitationPage(page.decode())),
        () => highlight(read)
      );
    }
    return () => {
      stop();
      for (const overlay of overlays) overlay.remove();
    };
  }, [citedList, citation]);

  return displayList ? (
    <div
      className="docx-runtime-viewer"
      data-reading={reading || undefined}
      ref={hostRef}
    >
      <DocxDisplayListViewer
        displayList={displayList}
        flush={reading}
        morePages={shown && !complete ? { width: shown.width } : undefined}
        onZoomChange={(level) => setZoom(Math.round(level * 100))}
        pinchZoom={compact && !reading}
        zoom={reading ? 1 : zoom === 'fit' ? 'fit' : zoom / 100}
      />
    </div>
  ) : null;
}
