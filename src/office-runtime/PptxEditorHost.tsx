import {
  EquationTextError,
  type PptxPresence,
  type PptxPresencePeer,
  presenceColorForClientId,
} from '@betteroffice/pptx';
import { analyzeOpenPresentation } from '@betteroffice/pptx/viewer';
import {
  type PptxCommandState,
  PptxEditor,
  type PptxEditorApi,
  type PptxEditorProps,
  type RibbonControls,
} from '@betteroffice/pptx-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { PaneLoading } from '@/components/ui/feedback';
import type {
  OfficeAnalysis,
  OfficeCitation,
  OfficeLocale,
  OfficeNotice,
  OfficeZoom,
} from '@/features/files/officeProtocol';
import { m } from '@/i18n';
import { CITATION_FILL, slideCitationItems, uniqueCitation } from './citations';
import { runtimeNotesWindow } from './notesWindow';
import { OfficeRibbon, type OfficeRibbonHost } from './OfficeRibbon';
import type {
  OfficeCollaboration,
  OfficeExporter,
  OfficeFlusher,
} from './officeCollaboration';
import { type CursorChannel, mappedPeers } from './officePresence';
import { editorMenus, splitCommand } from './pptxEditorMenus';
import { loadPptxFonts } from './pptxFonts';
import { pptxIcons } from './pptxIcons';
import { pptxStrings, presentAction } from './pptxMenus';
import { renderSlides, slideThumbnail } from './pptxRender';
import { PPTX_RIBBON } from './pptxRibbon';
import { PRESENTER_VIEW } from './presenterWindow';
import type {
  OfficeMenuReporter,
  OfficePositioner,
  OfficeRenderer,
  OfficeThumbnailer,
} from './runtimeMenus';
import { isFilmLink, type LinkedPicture } from './slideFilms';
import {
  readNotesSize,
  readViewToggle,
  writeNotesSize,
  writeViewToggle,
} from './viewToggles';
import './pptx-runtime.css';

/** The PPTX editor's presence over the frame's cursor channel: co-editors'
 * slides and shapes under the names Capy gives them. */
function pptxPresence(channel: CursorChannel): PptxPresence {
  const peers = mappedPeers(channel, (peer): PptxPresencePeer | null =>
    'slideId' in peer.cursor
      ? {
          cursorMovedAt: peer.movedAt,
          lastSeen: peer.seenAt,
          state: {
            clientId: peer.clientId,
            clock: 0,
            cursor: peer.cursor,
            user: {
              color: presenceColorForClientId(peer.clientId),
              name: peer.name,
            },
          },
        }
      : null
  );
  return {
    onPresence: (listener) => channel.subscribe(() => listener(peers())),
    get peers() {
      return peers();
    },
    setCursor: (cursor) => channel.send(cursor),
  };
}

export function PptxEditorHost({
  bytes,
  citation,
  collaboration,
  compact,
  onExporter,
  onFlusher,
  onLinkedPicture,
  fileName,
  initialZoom,
  insertPictureRef,
  locale,
  narrow,
  onAnalysis,
  onError,
  onMenus,
  onNotice,
  onAskPresenter,
  onPendingChange,
  onPresentingChange,
  onPositioner,
  onRenderer,
  onSave,
  onThumbnailer,
  onZoomChange,
  prepareImage,
  presentationFullscreen,
  readOnly,
  ribbon,
}: {
  bytes: Uint8Array;
  /** A chat citation's text: its slide shown and its lines marked as in View. */
  citation: OfficeCitation | null;
  collaboration: OfficeCollaboration;
  /** Below md: the ribbon is one row, with no zoom (as the PDF toolbar), font
   * picker or size box. */
  compact: boolean;
  onExporter: (exporter: OfficeExporter | null) => void;
  onFlusher: (flusher: OfficeFlusher | null) => void;
  /** A film picture to play: Ctrl/Cmd-click, Play film, or a click in the show. */
  onLinkedPicture: (picture: LinkedPicture) => void;
  fileName: string;
  /** The level the file was last shown at; fit to the window without. */
  initialZoom?: OfficeZoom;
  /** Set to place Insert › Manim film's still, linked to its film. */
  insertPictureRef: React.RefObject<
    ((bytes: Uint8Array, name: string, link: string) => void) | null
  >;
  locale: OfficeLocale;
  /** Below lg: the slide strip goes under the slide. */
  narrow: boolean;
  /** Once the first slide is painted, pictures included. */
  onAnalysis: (analysis: OfficeAnalysis) => void;
  onError: (error: Error) => void;
  onMenus: OfficeMenuReporter;
  /** A refusal (typing into an equation), shown once by the host. */
  onNotice: (notice: OfficeNotice) => void;
  /** Asks Capy for Presenter view's notes window, from a click in the show. */
  onAskPresenter: () => void;
  onPendingChange: (pending: boolean) => void;
  onPresentingChange: (presenting: boolean) => void;
  onPositioner: (positioner: OfficePositioner | null) => void;
  onRenderer: (renderer: OfficeRenderer | null) => void;
  onSave: () => void;
  onThumbnailer: (thumbnailer: OfficeThumbnailer | null) => void;
  onZoomChange: (zoom: OfficeZoom) => void;
  /** Shrinks an inserted image to the payer's plan cap. */
  prepareImage: (file: File) => Promise<File>;
  /** The show's full screen, Capy's. */
  presentationFullscreen: { active: boolean; request: () => void };
  /** Recovery: selection and copy only. */
  readOnly: boolean;
  ribbon: OfficeRibbonHost;
}) {
  const apiRef = useRef<PptxEditorApi | null>(null);
  const editorCollaboration = useMemo(
    () => ({
      ...collaboration,
      presence: pptxPresence(collaboration.cursors),
    }),
    [collaboration]
  );
  const [commandState, setCommandState] = useState<PptxCommandState | null>(
    null
  );
  const [presenter] = useState(() => runtimeNotesWindow(onAskPresenter));
  useEffect(() => () => presenter.dispose(), [presenter]);
  // Read once: the editor only takes it as its starting state.
  const [speakerNotes] = useState(() => readViewToggle('speakerNotes'));
  // Each show starts at the size last picked, in this editor or before.
  const [notesSize, setNotesSize] = useState(readNotesSize);
  const zoom = commandState?.zoom;
  useEffect(() => {
    if (zoom) onZoomChange(zoom === 'fit' ? 'fit' : Number(zoom));
  }, [onZoomChange, zoom]);
  // View's rule over every slide's text boxes, once the deck is painted: its
  // slide is shown and its lines marked until the next citation. ponytail:
  // every slide laid out per citation, as View lays them out at open.
  const [painted, setPainted] = useState(false);
  const [textMark, setTextMark] = useState<PptxEditorProps['textMark']>(null);
  useEffect(() => {
    setTextMark(null);
    const api = apiRef.current;
    if (!(citation && painted && api)) return;
    try {
      const { handle } = api;
      const items = handle.snapshot().slides.flatMap((_, slide) =>
        slideCitationItems(handle.layoutSlide(slide)).map((item) => ({
          ...item,
          slide,
        }))
      );
      const match = uniqueCitation(items, citation.quote);
      if (!(match?.rects.length && match.storyId)) return;
      // The slide changes, leaving the focus where it is (Q811 A).
      api.goToSlide(match.slide + 1);
      // A new object per citation: its slide scrolls to it once more. Its
      // lines show while the box still holds the quote (Q809 A).
      setTextMark({
        color: CITATION_FILL,
        holds: (text) => !!uniqueCitation([{ text }], citation.quote),
        storyId: match.storyId,
      });
    } catch {
      /* Best-effort navigation must not fail the editor. */
    }
  }, [citation, painted]);
  // The header's menus and Present run the editor's commands; Insert › Image
  // arrives with the file Capy's picker chose.
  useEffect(() => {
    if (!commandState) return;
    const presentable = commandState.enabled['view.presenterView'];
    onMenus({
      actions: [presentAction(locale, !presentable)],
      focus: () => apiRef.current?.focus(),
      menus: editorMenus(commandState, locale),
      run: (id, value, file) => {
        const api = apiRef.current;
        if (!api) return;
        // Capy opened the notes window: the show starts (or keeps going)
        // here. Without slides there is no show, and the window, expected by
        // nobody, closes itself.
        if (id === PRESENTER_VIEW) {
          if (!presentable) return;
          presenter.expect(value ?? '');
          api.runCommand('view.present');
          return;
        }
        if (file) {
          if (id === 'insert.image')
            void file
              .arrayBuffer()
              .then((buffer) =>
                api.insertImage(new Uint8Array(buffer), file.name, file.type)
              )
              // The editor reports its own insert failures.
              .catch(() => {});
          return;
        }
        api.runCommand(...splitCommand(id));
      },
    });
  }, [commandState, locale, onMenus, presenter]);
  useEffect(() => () => onMenus(null), [onMenus]);
  // A film's still from Capy, placed linked to the film; the editor shrinks
  // it as a picked image (prepareImage) and reports its own failures.
  useEffect(() => {
    insertPictureRef.current = (bytes, name, link) => {
      void apiRef.current
        ?.insertImage(bytes, name, 'image/jpeg', { link })
        .catch(() => {});
    };
    return () => {
      insertPictureRef.current = null;
    };
  }, [insertPictureRef]);
  // Capy prints the slides and saves the PNG: the sandboxed frame can do neither.
  useEffect(() => {
    onRenderer(async (kind) => {
      const api = apiRef.current;
      if (!(api && commandState)) throw new Error('Editor is still loading');
      const count = api.handle.snapshot().slides.length;
      return renderSlides(
        api.handle,
        kind === 'png'
          ? [commandState.slideIndex]
          : Array.from({ length: count }, (_, index) => index)
      );
    });
    return () => onRenderer(null);
  }, [commandState, onRenderer]);
  // A room swap (Epo 2026-10-22): the slide on screen, at the zoom first.
  useEffect(() => {
    onPositioner({
      read: () =>
        commandState
          ? { format: 'pptx', slide: commandState.slideIndex + 1 }
          : null,
      show: (position) => {
        const api = apiRef.current;
        if (!api || position.format !== 'pptx') return;
        if (position.zoom !== undefined)
          api.runCommand('view.zoom', String(position.zoom));
        api.goToSlide(position.slide);
      },
    });
    return () => onPositioner(null);
  }, [commandState, onPositioner]);
  // Slide 1 for the list cards; Capy asks after edits settle.
  useEffect(() => {
    onThumbnailer(async () => {
      const api = apiRef.current;
      if (!api) throw new Error('Editor is still loading');
      return slideThumbnail(api.handle);
    });
    return () => onThumbnailer(null);
  }, [onThumbnailer]);
  useEffect(() => {
    onExporter(async () => {
      const api = apiRef.current;
      if (!api) throw new Error('Editor is still loading');
      // save() refuses while accepted input is still pending.
      await api.flushPendingInput();
      return api.save();
    });
    onFlusher(async () => {
      if (!apiRef.current) throw new Error('Editor is still loading');
      await apiRef.current.flushPendingInput();
    });
    return () => {
      onExporter(null);
      onFlusher(null);
    };
  }, [onExporter, onFlusher]);
  useEffect(() => {
    if (!(import.meta.env.DEV && import.meta.env.VITE_USE_MSW !== 'false'))
      return;
    // The canvas requires trusted pointer capture. Use the same native text
    // command for this developer journey, then its ordinary replica broadcast.
    const editScenario = (event: Event) => {
      const api = apiRef.current;
      const text: unknown = (event as CustomEvent).detail;
      const story = api?.handle
        .snapshot()
        .slides[0]?.shapes.flatMap((shape) => shape.textStories)[0];
      if (!api || !story || typeof text !== 'string') return;
      api.handle.insertText(story.id, 0, text);
      api.refresh();
    };
    window.addEventListener('capy-scenario-edit-slide', editScenario);
    return () =>
      window.removeEventListener('capy-scenario-edit-slide', editScenario);
  }, []);
  const [fonts, setFonts] = useState<Awaited<
    ReturnType<typeof loadPptxFonts>
  > | null>(null);

  useEffect(() => {
    let cancelled = false;
    void loadPptxFonts().then(
      (loaded) => {
        if (!cancelled) setFonts(loaded);
      },
      (value: unknown) => {
        if (!cancelled)
          onError(value instanceof Error ? value : new Error(String(value)));
      }
    );
    return () => {
      cancelled = true;
      apiRef.current = null;
    };
  }, [onError]);

  const renderRibbon = useCallback(
    (controls: RibbonControls) => (
      <OfficeRibbon
        controls={controls}
        layout={PPTX_RIBBON}
        onBannerAction={ribbon.onBannerAction}
        onLeave={ribbon.onLeave}
        store={ribbon.store}
      />
    ),
    [ribbon]
  );
  if (!fonts)
    return <PaneLoading message={m.files_office_runtime_loading_editor()} />;
  return (
    <div className="office-editor-host">
      <PptxEditor
        className="office-editor-host"
        collaboration={editorCollaboration}
        defaultPresenterNotesSize={notesSize}
        defaultSpeakerNotes={speakerNotes}
        file={bytes}
        fileName={fileName}
        fonts={fonts}
        i18n={pptxStrings(locale)}
        icons={pptxIcons}
        initialZoom={initialZoom}
        linkedPictureAction={(url) =>
          isFilmLink(url) ? m.files_office_pptx_play_film() : null
        }
        notesWindow={presenter.notes}
        onCommandState={setCommandState}
        // Typing into an equation is refused: a notice, not a failure.
        onError={(error) =>
          error instanceof EquationTextError
            ? onNotice('equation-text')
            : onError(error)
        }
        // The deck the editor already holds: no second snapshot from the engine.
        onFirstPaint={(snapshot) => {
          onAnalysis(analyzeOpenPresentation({ snapshot: () => snapshot }));
          setPainted(true);
        }}
        onLinkedPicture={onLinkedPicture}
        onPendingChange={onPendingChange}
        onPresenterNotesSizeChange={(size) => {
          writeNotesSize(size);
          setNotesSize(size);
        }}
        onPresentingChange={onPresentingChange}
        onReady={(api) => {
          apiRef.current = api;
        }}
        // The save button and Ctrl/Cmd+S request the checkpoint; nothing serializes.
        onSaveRequest={() => {
          onSave();
        }}
        onSpeakerNotesChange={(visible) =>
          writeViewToggle('speakerNotes', visible)
        }
        prepareImage={prepareImage}
        presentationFullscreen={presentationFullscreen}
        readOnly={readOnly}
        ribbon={renderRibbon}
        // Present is a header action and Capy has no PPTX agent proposals.
        showFontPicker={!compact}
        showFontSizePicker={!compact}
        showPresentButton={false}
        showProposals={false}
        showZoomControl={!compact}
        singleRowToolbar
        // Below desktop the slide strip goes under the slide, as in view.
        stripBelow={narrow}
        textMark={textMark}
      />
    </div>
  );
}
