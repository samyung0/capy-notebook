import {
  analyzeOpenPresentation,
  type CanvasImageResolver,
  installEmbeddedFonts,
  openPresentation,
  type PresentationAnalysis,
  type PresentationViewerHandle,
  paintSlide,
  removeFontFaces,
  type SlideDisplayList,
  sizeCanvasForSlide,
} from '@betteroffice/pptx/viewer';
import {
  IconSetContext,
  LocaleProvider,
  PresentationOverlay,
} from '@betteroffice/pptx-react/presentation';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import type {
  OfficeCitation,
  OfficeLocale,
  OfficeZoom,
} from '@/features/files/officeProtocol';
import { m } from '@/i18n';
import { cn } from '@/lib/cn';
import { officeMark } from '@/lib/officeMarks';
import { useMediaQuery } from '@/lib/useMediaQuery';
import { CITATION_FILL, slideCitationItems, uniqueCitation } from './citations';
import { afterPaint, decodeKept, encodeKept } from './keptPages';
import { runtimeNotesWindow } from './notesWindow';
import { loadPptxDeckFonts } from './pptxFonts';
import { pptxIcons } from './pptxIcons';
import { PptxImageCache } from './pptxImageCache';
import { pptxStrings, pptxT, presentAction, viewerMenus } from './pptxMenus';
import { renderSlides } from './pptxRender';
import { runtimeEngines } from './prewarm';
import type {
  OfficeMenuReporter,
  OfficePositioner,
  OfficeRenderer,
} from './runtimeMenus';
import {
  filmPictureAt,
  type LinkedPicture,
  playFilmAction,
} from './slideFilms';
import { TablerIcon } from './TablerIcon';
import { notes } from './tablerGlyphs';
import {
  readNotesSize,
  readViewToggle,
  writeNotesSize,
  writeViewToggle,
} from './viewToggles';
import './pptx-runtime.css';

/** A laid-out slide and its speaker notes. */
type Slide = { frame: SlideDisplayList; notes: string };

export function PptxViewer({
  bytes,
  citation,
  initialZoom = 'fit',
  kept,
  locale,
  narrow,
  onAnalysis,
  onError,
  onKeep,
  onLinkedPicture,
  onMenus,
  onAskPresenter,
  onPositioner,
  onPresentingChange,
  onRenderer,
  onZoomChange,
  presentationFullscreen,
}: {
  bytes: Uint8Array;
  citation: OfficeCitation | null;
  /** The level the file was last shown at; fit to the window without. */
  initialZoom?: OfficeZoom;
  /** What a View of these bytes kept on this device (Q792 A). */
  kept?: ArrayBuffer;
  locale: OfficeLocale;
  /** Capy's window is below desktop width: the strip goes under the slide. */
  narrow: boolean;
  onAnalysis: (analysis: PresentationAnalysis) => void;
  onError: (error: Error) => void;
  /** The deck's slides are laid out: the record to keep. */
  onKeep: (record: ArrayBuffer) => void;
  /** A click on a film picture, here or in the show. */
  onLinkedPicture: (picture: LinkedPicture) => void;
  onMenus: OfficeMenuReporter;
  /** Asks Capy for Presenter view's notes window, from a click in the show. */
  onAskPresenter: () => void;
  onPositioner: (positioner: OfficePositioner | null) => void;
  onPresentingChange: (presenting: boolean) => void;
  onRenderer: (renderer: OfficeRenderer | null) => void;
  onZoomChange: (zoom: OfficeZoom) => void;
  /** The show's full screen, Capy's. */
  presentationFullscreen: { active: boolean; request: () => void };
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  // The scale the visible canvas was last painted at, for its clicks.
  const paintedScaleRef = useRef(1);
  // As pptx-react's narrow layout: below desktop, or a frame under 640px.
  const stripBelow = useMediaQuery('(max-width: 639.98px)') || narrow;
  const stageRef = useRef<HTMLDivElement>(null);
  const handleRef = useRef<PresentationViewerHandle | null>(null);
  const imagesRef = useRef(new PptxImageCache());
  const paintGenerationRef = useRef(0);
  // The open deck's analysis, reported once the first slide is painted.
  const pendingAnalysisRef = useRef<PresentationAnalysis | null>(null);
  const [slideIndex, setSlideIndex] = useState(0);
  // Every slide, laid out at open as the editor's strip does; null while opening.
  // ponytail: eager layout of the whole deck; lay thumbnails out on scroll if large decks open slowly.
  const [slides, setSlides] = useState<Slide[] | null>(null);
  const [stageSize, setStageSize] = useState({ height: 0, width: 0 });
  // View › Zoom, as the editor's; the host carries it to the next frame.
  const [zoom, setZoom] = useState(initialZoom);
  useEffect(() => onZoomChange(zoom), [onZoomChange, zoom]);
  // The slide a show starts from; null while not presenting.
  const [presenting, setPresenting] = useState<number | null>(null);
  const [presenter] = useState(() => runtimeNotesWindow(onAskPresenter));
  useEffect(() => () => presenter.dispose(), [presenter]);
  // The same remembered choice as edit mode; hidden by default.
  const [speakerNotes, setSpeakerNotes] = useState(() =>
    readViewToggle('speakerNotes')
  );
  const toggleSpeakerNotes = useCallback(() => {
    setSpeakerNotes(!speakerNotes);
    writeViewToggle('speakerNotes', !speakerNotes);
  }, [speakerNotes]);
  const slideCount = slides?.length ?? 0;
  const slideIndexRef = useRef(slideIndex);
  slideIndexRef.current = slideIndex;

  // View mode offers what works here: Download, Print, Present, the zoom and
  // the notes.
  useEffect(() => {
    if (!slides) return;
    const hasSlides = slides.length > 0;
    onMenus({
      actions: hasSlides ? [presentAction(locale)] : [],
      menus: viewerMenus(locale, hasSlides, speakerNotes, String(zoom)),
      run: (id, value) => {
        if (!hasSlides) return;
        const [command, level] = id.split(':');
        if (command === 'view.zoom' && level)
          setZoom(level === 'fit' ? 'fit' : Number(level));
        if (id === 'view.present') setPresenting(slideIndexRef.current);
        if (id === 'view.present:start') setPresenting(0);
        if (id === 'view.presenterView') {
          presenter.expect(value ?? '');
          setPresenting((current) => current ?? slideIndexRef.current);
        }
        if (id === 'view.speakerNotes') toggleSpeakerNotes();
      },
    });
  }, [
    locale,
    onMenus,
    presenter,
    slides,
    speakerNotes,
    toggleSpeakerNotes,
    zoom,
  ]);
  const isPresenting = presenting !== null;
  useEffect(() => {
    if (!isPresenting) return;
    onPresentingChange(true);
    return () => onPresentingChange(false);
  }, [isPresenting, onPresentingChange]);
  useEffect(() => () => onMenus(null), [onMenus]);

  // Capy prints the slides and saves the PNG: the sandboxed frame can do neither.
  useEffect(() => {
    if (!slides) return;
    onRenderer(async (kind) => {
      const handle = handleRef.current;
      if (!handle) throw new Error('The presentation is not open');
      return renderSlides(
        handle,
        kind === 'png'
          ? [slideIndexRef.current]
          : slides.map((_, index) => index)
      );
    });
    return () => onRenderer(null);
  }, [onRenderer, slides]);
  // Where the reader is, for the editor after View (Q608 A): the slide.
  useEffect(() => {
    onPositioner({
      read: () => ({ format: 'pptx', slide: slideIndexRef.current + 1 }),
    });
    return () => onPositioner(null);
  }, [onPositioner]);
  const frame = slides?.[slideIndex]?.frame ?? null;
  // The film picture under a pointer on the canvas, and its box on screen.
  const filmPictureUnder = (event: React.MouseEvent<HTMLCanvasElement>) => {
    if (!frame) return null;
    const box = event.currentTarget.getBoundingClientRect();
    const scale = paintedScaleRef.current;
    const picture = filmPictureAt(
      frame,
      (event.clientX - box.left) / scale,
      (event.clientY - box.top) / scale
    );
    if (!(picture?.link && picture.w > 0 && picture.h > 0)) return null;
    return {
      rect: {
        height: picture.h * scale,
        width: picture.w * scale,
        x: box.left + picture.x * scale,
        y: box.top + picture.y * scale,
      },
      url: picture.link,
    };
  };
  const accessibleItems = useMemo(
    () => (frame ? slideA11yItems(frame) : []),
    [frame]
  );

  // The slides this device kept for these bytes (Q792 A), for the first open.
  const keptRef = useRef(kept);
  const onKeepRef = useRef(onKeep);
  onKeepRef.current = onKeep;
  useEffect(() => {
    let disposed = false;
    let handle: PresentationViewerHandle | null = null;
    let embedded: FontFace[] = [];
    const record = decodeKept<{ slides: Slide[] }>(keptRef.current, 'pptx');
    keptRef.current = undefined;
    setSlides(null);
    setSlideIndex(0);
    pendingAnalysisRef.current = null;
    void Promise.all([
      runtimeEngines['pptx:view'](),
      loadPptxDeckFonts(bytes),
    ]).then(
      async ([, fonts]) => {
        if (disposed) return;
        try {
          handle = openPresentation(bytes, { fonts });
          handleRef.current = handle;
          // The deck's own faces, so the canvas paints what layout measured.
          const added = await installEmbeddedFonts(handle);
          if (disposed) {
            removeFontFaces(added);
            return;
          }
          embedded = added;
          const analysis = analyzeOpenPresentation(handle);
          const open = handle;
          // The deck still opens (its pictures and embedded faces come from
          // it), but kept slides skip their layout.
          if (record) officeMark('kept', { slides: record.meta.slides.length });
          const laidOut =
            record?.meta.slides ??
            open.snapshot().slides.map((slide, index) => ({
              frame: open.layoutSlide(index),
              notes: slide.notes ?? '',
            }));
          setSlides(laidOut);
          if (!record)
            void afterPaint().then(() => {
              const keep = encodeKept('pptx', { slides: laidOut });
              if (keep && !disposed) onKeepRef.current(keep);
            });
          // A deck without slides has nothing to paint.
          if (laidOut.length === 0) onAnalysis(analysis);
          else pendingAnalysisRef.current = analysis;
        } catch (value) {
          onError(toError(value));
        }
      },
      (value: unknown) => {
        if (!disposed) onError(toError(value));
      }
    );
    return () => {
      disposed = true;
      paintGenerationRef.current += 1;
      handleRef.current = null;
      handle?.dispose();
      removeFontFaces(embedded);
      imagesRef.current.clear();
    };
  }, [bytes, onAnalysis, onError]);

  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const update = () =>
      setStageSize({ height: stage.clientHeight, width: stage.clientWidth });
    update();
    const observer = new ResizeObserver(update);
    observer.observe(stage);
    return () => observer.disconnect();
  }, []);

  const [highlight, setHighlight] = useState<{
    slide: number;
    rects: ReturnType<typeof slideCitationItems>[number]['rects'];
  } | null>(null);
  // The highlight last scrolled into view: a zoomed slide scrolls to each new
  // one once, as the DOCX viewer does.
  const scrolledHighlightRef = useRef<typeof highlight>(null);
  useEffect(() => {
    setHighlight(null);
    if (!citation || !slides?.length) return;
    try {
      const items = slides.flatMap((slide, index) =>
        slideCitationItems(slide.frame).map((item) => ({
          ...item,
          slide: index,
        }))
      );
      const match = uniqueCitation(items, citation.quote);
      if (!match?.rects.length) return;
      setHighlight(match);
      setSlideIndex(match.slide);
    } catch {
      /* Best-effort navigation must not fail the viewer. */
    }
  }, [citation, slides]);

  const resolveImage = useCallback((assetId: string) => {
    const cached = imagesRef.current.get(assetId);
    if (cached) return cached;
    const bytes = handleRef.current?.mediaBytes(assetId);
    const pending = bytes
      ? createImageBitmap(new Blob([bytes.slice()]))
      : Promise.resolve(null);
    imagesRef.current.set(assetId, pending);
    return pending;
  }, []);

  useEffect(() => {
    const generation = ++paintGenerationRef.current;
    const canvas = canvasRef.current;
    if (!canvas || !frame || stageSize.height === 0 || stageSize.width === 0)
      return;
    // The editor's scale: its fit zoom (pptx-react fitScale) or the level.
    const scale =
      zoom === 'fit'
        ? Math.min(
            (stageSize.width - 40) / frame.width,
            (stageSize.height - 40) / frame.height,
            1
          )
        : zoom;
    const dpr = window.devicePixelRatio || 1;
    const renderCanvas = document.createElement('canvas');
    sizeCanvasForSlide(renderCanvas, frame, dpr, scale);
    const context = renderCanvas.getContext('2d');
    if (!context) return;
    void paintSlide(context, frame, dpr, scale, { resolveImage }).then(
      () => {
        if (generation !== paintGenerationRef.current) return;
        const visibleCanvas = canvasRef.current;
        if (!visibleCanvas) return;
        if (highlight?.slide === slideIndex) {
          context.save();
          context.setTransform(dpr * scale, 0, 0, dpr * scale, 0, 0);
          context.fillStyle = CITATION_FILL;
          for (const rect of highlight.rects)
            context.fillRect(rect.x, rect.y, rect.w, rect.h);
          context.restore();
        }
        sizeCanvasForSlide(visibleCanvas, frame, dpr, scale);
        paintedScaleRef.current = scale;
        const visibleContext = visibleCanvas.getContext('2d');
        if (visibleContext) visibleContext.drawImage(renderCanvas, 0, 0);
        const host = stageRef.current;
        const [first] = highlight?.rects ?? [];
        if (
          highlight?.slide === slideIndex &&
          scrolledHighlightRef.current !== highlight &&
          host &&
          first
        ) {
          scrolledHighlightRef.current = highlight;
          // The first rect's place in the scroller's visible box; a rect
          // already in view (always at Fit) leaves the scroll alone.
          const canvasBox = visibleCanvas.getBoundingClientRect();
          const hostBox = host.getBoundingClientRect();
          const left = canvasBox.left - hostBox.left + first.x * scale;
          const top = canvasBox.top - hostBox.top + first.y * scale;
          const width = first.w * scale;
          const height = first.h * scale;
          if (
            left < 0 ||
            top < 0 ||
            left + width > host.clientWidth ||
            top + height > host.clientHeight
          )
            host.scrollTo(
              host.scrollLeft + left + width / 2 - host.clientWidth / 2,
              host.scrollTop + top + height / 2 - host.clientHeight / 2
            );
        }
        const analysis = pendingAnalysisRef.current;
        pendingAnalysisRef.current = null;
        if (analysis) onAnalysis(analysis);
      },
      (value: unknown) => {
        if (generation === paintGenerationRef.current) onError(toError(value));
      }
    );
    return () => {
      paintGenerationRef.current += 1;
    };
  }, [
    frame,
    onAnalysis,
    onError,
    resolveImage,
    stageSize,
    highlight,
    slideIndex,
    zoom,
  ]);

  return (
    <div className={cn('pptx-viewer', stripBelow && 'pptx-viewer-narrow')}>
      <div className="pptx-viewer-workspace">
        {/* The slide navigation in both modes; no pager under it. */}
        {slides && slideCount > 0 && (
          <aside
            aria-label={m.files_office_slide_count({ count: slideCount })}
            className="pptx-viewer-strip"
          >
            {slides.map((slide, index) => (
              <button
                aria-current={index === slideIndex ? 'page' : undefined}
                className="pptx-viewer-slide"
                key={index}
                onClick={() => setSlideIndex(index)}
                type="button"
              >
                <span className="pptx-viewer-slide-number">{index + 1}</span>
                <span
                  aria-hidden="true"
                  className="pptx-viewer-slide-preview"
                  style={{
                    aspectRatio: `${slide.frame.width} / ${slide.frame.height}`,
                  }}
                >
                  <SlideThumbnail
                    frame={slide.frame}
                    resolveImage={resolveImage}
                  />
                </span>
              </button>
            ))}
          </aside>
        )}
        <div className="pptx-viewer-stage">
          <div className="pptx-viewer-scroll" ref={stageRef}>
            {frame ? (
              <>
                <div aria-hidden="true" className="pptx-viewer-canvas">
                  {/* A film picture plays on click (Epo 2026-11-30: in place). */}
                  <canvas
                    onClick={(event) => {
                      const picture = filmPictureUnder(event);
                      if (picture) onLinkedPicture(picture);
                    }}
                    onPointerMove={(event) => {
                      event.currentTarget.style.cursor = filmPictureUnder(event)
                        ? 'pointer'
                        : '';
                    }}
                    ref={canvasRef}
                  />
                </div>
                <div
                  aria-label={m.files_office_slide_content({
                    current: slideIndex + 1,
                    total: slideCount,
                  })}
                  className="office-a11y-only"
                  role="region"
                >
                  {accessibleItems.length > 0 ? (
                    accessibleItems.map((item, index) => {
                      const key = `${item.kind}:${index}:${item.text}`;
                      if (item.kind === 'chart') {
                        return (
                          <div
                            aria-label={m.files_office_slide_chart({
                              label: item.text,
                            })}
                            key={key}
                            role="img"
                          />
                        );
                      }
                      return (
                        <p key={key}>
                          {item.kind === 'placeholder'
                            ? m.files_office_slide_placeholder({
                                label: item.text,
                              })
                            : item.text}
                        </p>
                      );
                    })
                  ) : (
                    <p>{m.files_office_slide_no_accessible_content()}</p>
                  )}
                </div>
              </>
            ) : (
              slides && <p>{m.files_office_no_slides()}</p>
            )}
          </div>
          {slides && slideCount > 0 && (
            // As the editor's Notes button (pptx-react's pptx-notes-toggle).
            <button
              aria-label={pptxT(locale)('notes.toggle')}
              aria-pressed={speakerNotes}
              className="pptx-viewer-notes-toggle"
              data-testid="pptx-notes-toggle"
              onClick={toggleSpeakerNotes}
              title={pptxT(locale)('notes.toggle')}
              type="button"
            >
              <TablerIcon glyph={notes} />
              <span>{pptxT(locale)('notes.toggle')}</span>
            </button>
          )}
        </div>
      </div>
      {slides && slideCount > 0 && speakerNotes && (
        <div className="pptx-viewer-notes">
          <span className="pptx-viewer-notes-label" id="pptx-viewer-notes">
            {m.files_office_speaker_notes()}
          </span>
          <div
            aria-labelledby="pptx-viewer-notes"
            className="pptx-viewer-notes-text"
            role="note"
          >
            {slides[slideIndex]?.notes}
          </div>
        </div>
      )}
      {presenting !== null && handleRef.current && slideCount > 0 && (
        <LocaleProvider i18n={pptxStrings(locale)}>
          <IconSetContext.Provider value={pptxIcons}>
            <PresentationOverlay
              defaultNotesSize={readNotesSize()}
              fullscreen={presentationFullscreen}
              handle={handleRef.current}
              linkedPictureAction={playFilmAction}
              notesFor={(index) => slides?.[index]?.notes ?? ''}
              notesWindow={presenter.notes}
              onError={(value) => onError(toError(value))}
              onExit={(index) => {
                setPresenting(null);
                setSlideIndex(index);
              }}
              onLinkedPicture={onLinkedPicture}
              onNotesSizeChange={(size) => writeNotesSize(size)}
              resolveImage={resolveImage}
              slideCount={slideCount}
              startIndex={presenting}
            />
          </IconSetContext.Provider>
        </LocaleProvider>
      )}
    </div>
  );
}

/** pptx-react's SlideThumbnail, painted at the strip's 126px width and never
 * shown wider. */
function SlideThumbnail({
  frame,
  resolveImage,
}: {
  frame: SlideDisplayList;
  resolveImage: CanvasImageResolver;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = canvasRef.current;
    const context = canvas?.getContext('2d');
    if (!canvas || !context) return;
    const scale = 126 / frame.width;
    const dpr = window.devicePixelRatio || 1;
    sizeCanvasForSlide(canvas, frame, dpr, scale);
    // Fills its frame, which is narrower in the narrow layout or beside the
    // rail's scrollbar.
    canvas.style.width = '100%';
    canvas.style.height = 'auto';
    void paintSlide(context, frame, dpr, scale, { resolveImage }).catch(
      () => undefined
    );
  }, [frame, resolveImage]);
  return <canvas ref={canvasRef} />;
}

type SlideA11yItem = {
  kind: 'chart' | 'placeholder' | 'text';
  text: string;
};

function slideA11yItems(frame: SlideDisplayList): SlideA11yItem[] {
  const items: SlideA11yItem[] = [];
  const add = (kind: SlideA11yItem['kind'], text: string) => {
    const normalized = text.replace(/\s+/g, ' ').trim();
    if (!normalized) return;
    items.push({ kind, text: normalized });
  };

  for (const primitive of frame.primitives) {
    switch (primitive.kind) {
      case 'textBox':
        for (const paragraph of primitive.paragraphs) {
          add('text', paragraph.runs.map((run) => run.text).join(''));
        }
        break;
      case 'placeholder':
        add('placeholder', primitive.label ?? primitive.name);
        break;
      case 'chart':
        add('chart', primitive.label || primitive.name);
        break;
      default:
        break;
    }
  }

  return items;
}

function toError(value: unknown) {
  return value instanceof Error ? value : new Error(String(value));
}
