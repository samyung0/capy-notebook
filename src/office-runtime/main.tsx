import {
  Component,
  type ReactNode,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { createRoot } from 'react-dom/client';
import { PaneLoading } from '@/components/ui/feedback';
import {
  isOfficeHostMessage,
  OFFICE_PROTOCOL_VERSION,
  type OfficeAnalysis,
  type OfficeCitation,
  type OfficeFormat,
  type OfficeHostMessage,
  type OfficeLocale,
  type OfficeMode,
  type OfficeNotice,
  type OfficeRuntimePayload,
  type OfficeZoom,
} from '@/features/files/officeProtocol';
import {
  parentOriginFromRuntimeUrl,
  presenterTokenFromUrl,
  runtimeHintFromUrl,
} from '@/features/files/officeRuntimeConfig';
import { m, setLocale } from '@/i18n';
import {
  fitImage,
  ImageTooLargeError,
  ImageUnreadableError,
} from '@/lib/fitImage';
import { officeMark } from '@/lib/officeMarks';
import { THEMES } from '@/theme/theme';
import { reportInput } from './activity';
import { useBottomInset } from './bottomInset';
import { dropDocxViewerWorker } from './docxViewerWorker';
import { ImageBudgetError, imageRoom } from './imageBudget';
import type {
  OfficeExporter,
  OfficeFlusher,
  OfficeReplica,
} from './officeCollaboration';
import { type CursorChannel, createCursorChannel } from './officePresence';
import { handOverPresenterWindow, PRESENTER_VIEW } from './presenterWindow';
import { prewarmRuntime, runtimeChunks } from './prewarm';
import {
  createRibbonStore,
  findRibbonEntry,
  returnKeys,
  ribbonChrome,
} from './ribbonStore';
import {
  type OfficeCaptureScope,
  type OfficeMenuSource,
  type OfficePositioner,
  type OfficeRenderer,
  type OfficeThumbnailer,
  pausedMenus,
  runsWhilePaused,
} from './runtimeMenus';
import { runtimeView } from './runtimeView';
import { slideFilmReporter } from './slideFilms';
import { idle } from './thumbnail';
import '../../vendor/betteroffice/packages/docx-react/dist/styles.css';
// After docx-react's styles: its variables are overridden with Capy's.
import './office-runtime.css';

const parentOrigin = parentOriginFromRuntimeUrl();

const DocxViewer = runtimeView(
  runtimeChunks['docx:view'],
  (module) => module.DocxViewer
);
const XlsxViewer = runtimeView(
  runtimeChunks['xlsx:view'],
  (module) => module.XlsxViewer
);
const PptxViewer = runtimeView(
  runtimeChunks['pptx:view'],
  (module) => module.PptxViewer
);
const XlsxEditorHost = runtimeView(
  runtimeChunks['xlsx:edit'],
  (module) => module.XlsxEditorHost
);
const PptxEditorHost = runtimeView(
  runtimeChunks['pptx:edit'],
  (module) => module.PptxEditorHost
);
const DocxEditorHost = runtimeView(
  runtimeChunks['docx:edit'],
  (module) => module.DocxEditorHost
);

interface LoadedFile {
  bytes: Uint8Array;
  /** Edit loads only: the session's Yjs client id (Q213). */
  clientId?: number;
  epoch?: number;
  fileName: string;
  format: OfficeFormat;
  /** Edit loads only: what the room could still grow by when it opened. */
  growthBudgetBytes?: number;
  /** Edit loads only: the payer's plan image cap. */
  imageMaxBytes?: number;
  initialUpdate?: Uint8Array;
  keep?: boolean;
  /** DOCX View loads only: the pages a View of these bytes kept on this
   * device, and whether the host keeps what this view draws (Q894 A). */
  kept?: ArrayBuffer;
  revision: number;
  /** A DOCX edit load's id for the editor's layout worker (Q219). */
  workerClientId?: number;
  /** Where the viewer or editor opens; the format's default without. */
  zoom?: OfficeZoom;
}

/** How long a ribbon command waits for input to settle: the host's own flush limit. */
const COMMAND_SETTLE_MS = 30_000;

function OfficeRuntime() {
  const [file, setFile] = useState<LoadedFile | null>(null);
  const [citation, setCitation] = useState<OfficeCitation | null>(null);
  const [mode, setMode] = useState<OfficeMode>('view');
  const [appearance, setAppearance] = useState(false);
  const [dark, setDark] = useState(false);
  const [narrow, setNarrow] = useState(false);
  // Below md: a DOCX opens fitted to the pane, and a pinch zooms it.
  const [compact, setCompact] = useState(false);
  const compactRef = useRef(false);
  const [locale, setLocaleState] = useState<OfficeLocale>('en');
  const menuSourceRef = useRef<OfficeMenuSource | null>(null);
  const rendererRef = useRef<OfficeRenderer | null>(null);
  const positionerRef = useRef<OfficePositioner | null>(null);
  const thumbnailerRef = useRef<OfficeThumbnailer | null>(null);
  // Whether a local edit may change the capture; every edit without one.
  const captureScopeRef = useRef<OfficeCaptureScope | null>(null);
  const revisionRef = useRef<number | null>(null);
  const cursorsRef = useRef<CursorChannel | null>(null);
  // PPTX Presenter view: Capy opens the notes window, even from a click here.
  const askPresenter = useCallback(() => {
    if (revisionRef.current !== null)
      post({
        id: PRESENTER_VIEW,
        revision: revisionRef.current,
        type: 'open-presenter',
      });
  }, []);
  const presentingRef = useRef(false);
  const reportPresenting = useCallback((presenting: boolean) => {
    presentingRef.current = presenting;
    if (revisionRef.current !== null)
      post({ presenting, revision: revisionRef.current, type: 'presenting' });
  }, []);
  // A film picture's click: Capy plays the film over it until the view moves.
  const [reportLinkedPicture] = useState(() =>
    slideFilmReporter(
      ({ rect, url }) => {
        if (revisionRef.current !== null)
          post({
            rect,
            revision: revisionRef.current,
            type: 'linked-picture',
            url,
          });
      },
      () => {
        if (revisionRef.current !== null)
          post({ revision: revisionRef.current, type: 'linked-picture-close' });
      },
      () => presentingRef.current
    )
  );
  // A show's full screen is Capy's, taking the frame and a slide's film.
  const [hostFullscreen, setHostFullscreen] = useState(false);
  const presentationFullscreen = useMemo(
    () => ({
      active: hostFullscreen,
      request: () => {
        if (revisionRef.current !== null)
          post({ revision: revisionRef.current, type: 'request-fullscreen' });
      },
    }),
    [hostFullscreen]
  );
  // Insert › Manim film's still, from Capy's picker, for the editor to place.
  const insertPictureRef = useRef<
    ((bytes: Uint8Array, name: string, link: string) => void) | null
  >(null);
  // The host keeps the zoom for the next frame (View↔Edit, a reload).
  const zoomSentRef = useRef<OfficeZoom | undefined>(undefined);
  const reportZoom = useCallback((zoom: OfficeZoom) => {
    if (revisionRef.current === null || zoom === zoomSentRef.current) return;
    zoomSentRef.current = zoom;
    post({ revision: revisionRef.current, type: 'zoom', zoom });
  }, []);
  // Capy keeps its floating tools button above the frame's bottom chrome.
  const reportInset = useCallback((inset: number) => {
    if (revisionRef.current !== null)
      post({ inset, revision: revisionRef.current, type: 'bottom-inset' });
  }, []);
  useBottomInset(
    file?.format === 'xlsx' || file?.format === 'pptx',
    reportInset
  );
  // When `load` arrived, for the ready timings.
  const loadedAtRef = useRef(0);
  const epochRef = useRef<number | null>(null);
  const replicaRef = useRef<OfficeReplica | null>(null);
  const unsubscribeRef = useRef<(() => void) | null>(null);
  const pendingUpdates = useRef<Uint8Array[]>([]);
  const exporterRef = useRef<OfficeExporter | null>(null);
  const flusherRef = useRef<OfficeFlusher | null>(null);
  const pausedRef = useRef(false);
  const composingRef = useRef(false);
  const pointersRef = useRef(new Set<number>());
  const hostPendingRef = useRef(false);
  const interactionWaiters = useRef<(() => void)[]>([]);
  // Pending input is the editors' own and an open composition. A held pointer
  // is a gesture, not input: `flush` (save, export, handoff) waits for it, so
  // a click with no edit leaves the header Saved and the mode switch enabled.
  const reportPending = useCallback(() => {
    const revision = revisionRef.current;
    if (revision !== null)
      post({
        dirty: hostPendingRef.current || composingRef.current,
        revision,
        type: 'dirty',
      });
  }, []);
  const reportHostPending = useCallback(
    (pending: boolean) => {
      hostPendingRef.current = pending;
      reportPending();
    },
    [reportPending]
  );
  const reportFlusher = useCallback((flusher: OfficeFlusher | null) => {
    flusherRef.current = flusher;
  }, []);
  const finishInteraction = useCallback(() => {
    queueMicrotask(() =>
      queueMicrotask(() => {
        reportPending();
        if (!composingRef.current && !pointersRef.current.size) {
          for (const resolve of interactionWaiters.current.splice(0)) resolve();
        }
      })
    );
  }, [reportPending]);
  const flush = useCallback(async () => {
    if (composingRef.current || pointersRef.current.size) {
      await new Promise<void>((resolve) =>
        interactionWaiters.current.push(resolve)
      );
    }
    await flusherRef.current?.();
  }, []);
  // Every pause (handoff, replaced, recovery, connecting, discarding) puts
  // the editor in its read-only mode: selecting and copying work, nothing
  // edits. Until that mode reaches the editor, the gates below hold input.
  const [readOnly, setReadOnly] = useState(false);
  const readOnlyRef = useRef(false);
  useLayoutEffect(() => {
    readOnlyRef.current = readOnly;
  }, [readOnly]);
  const holding = () => pausedRef.current && !readOnlyRef.current;
  // The tab holds back its collaboration messages (`sending`): the XLSX
  // editor refuses edits with a busy cursor; DOCX and PPTX pause instead.
  const [sending, setSending] = useState(false);
  // The host's narrowed canEdit, kept for a `load` that comes after it (a
  // runtime that boots before the source loads gets set-capabilities first).
  const canEditRef = useRef<boolean | null>(null);
  // Only an editor pauses; a viewer has nothing to edit.
  const pausedFor = (canEdit: boolean) => epochRef.current !== null && !canEdit;
  const reportExporter = useCallback((exporter: OfficeExporter | null) => {
    exporterRef.current = exporter;
  }, []);
  const reportRenderer = useCallback((renderer: OfficeRenderer | null) => {
    rendererRef.current = renderer;
  }, []);
  const reportPositioner = useCallback(
    (positioner: OfficePositioner | null) => {
      positionerRef.current = positioner;
    },
    []
  );
  // Where the reader is, at the zoom last reported, which the next frame
  // applies first.
  const readPosition = () => {
    const position = positionerRef.current?.read() ?? null;
    const zoom = zoomSentRef.current;
    return position && zoom !== undefined ? { ...position, zoom } : position;
  };
  const reportThumbnailer = useCallback(
    (thumbnailer: OfficeThumbnailer | null, scope?: OfficeCaptureScope) => {
      thumbnailerRef.current = thumbnailer;
      captureScopeRef.current = scope ?? null;
    },
    []
  );
  // Editors re-report their menus as selection state changes: the host gets
  // the latest once things settle, and only when it differs.
  const menusSent = useRef('');
  const menusTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // An editor's menus wait for its replica, as the old Save button did:
  // anything in them (File › Save first) can then reach the room.
  const sendMenusNow = useCallback(() => {
    const revision = revisionRef.current;
    const current = menuSourceRef.current;
    if (revision === null || (epochRef.current !== null && !replicaRef.current))
      return;
    const menus = current?.menus ?? [];
    // A paused editor lists its editing items disabled (File › Save too).
    const editing = epochRef.current !== null;
    const shown = editing && pausedRef.current ? pausedMenus(menus) : menus;
    // An editor's other menus are its ribbon's: Capy draws File and, while the
    // ribbon is on screen, the tab line. So `ribbon` is the frame's word that it
    // is drawn, which the host's strips go by.
    const ribbon = editing ? ribbonChrome(ribbonRef.current.get()) : null;
    const payload = {
      actions: current?.actions ?? [],
      menus: editing ? shown.filter((menu) => menu.id === 'file') : shown,
      ...(ribbon && { ribbon }),
    };
    const text = JSON.stringify(payload);
    if (text === menusSent.current) return;
    menusSent.current = text;
    post({ ...payload, revision, type: 'menus' });
  }, []);
  const sendMenus = useCallback(() => {
    if (menusTimer.current) clearTimeout(menusTimer.current);
    menusTimer.current = setTimeout(sendMenusNow, 50);
  }, [sendMenusNow]);
  // A tab click answers at once; the state stays out of React, so moving
  // between tabs renders the ribbon alone (OfficeRibbon).
  const [ribbon] = useState(() => createRibbonStore(() => sendMenusNow()));
  const ribbonRef = useRef(ribbon);
  // A press on the ribbon keeps the document's focus, so nothing settles input
  // as the old menu's click did (`focus-left`): a command settles it first, in
  // order, runs under the same pause, then hands the keys back. A flush ends a
  // held DOCX press rather than wait on it; the limit is for an engine that
  // never answers, the host's own flush limit.
  const commandsRef = useRef(Promise.resolve());
  const settleAndRun = useCallback(
    async (id: string, value?: string, file?: File) => {
      // A press may leave a composition open; only its blur ends it.
      if (composingRef.current)
        (document.activeElement as HTMLElement | null)?.blur();
      if (replicaRef.current)
        await Promise.race([
          flush().catch(() => {}),
          new Promise((resolve) => setTimeout(resolve, COMMAND_SETTLE_MS)),
        ]);
      const source = menuSourceRef.current;
      if (
        !source ||
        (epochRef.current !== null &&
          pausedRef.current &&
          !runsWhilePaused(source, id))
      )
        return;
      source.run(id, value, file);
      returnKeys(ribbonRef.current.focusDocument);
    },
    [flush]
  );
  const runCommand = useCallback(
    (id: string, value?: string, file?: File) => {
      commandsRef.current = commandsRef.current
        .then(() => settleAndRun(id, value, file))
        .catch((error: unknown) => {
          if (revisionRef.current !== null)
            post({
              message: error instanceof Error ? error.message : String(error),
              revision: revisionRef.current,
              type: 'error',
            });
        });
    },
    [settleAndRun]
  );
  // The ribbon runs the menus' commands in the frame.
  const shareMenus = useCallback(() => {
    const source = menuSourceRef.current;
    const menus = source?.menus ?? [];
    ribbon.setMenus(
      epochRef.current !== null && pausedRef.current
        ? pausedMenus(menus)
        : menus,
      source &&
        ((id, value, file) => {
          // Capy opens the presenter window, as for its header's item.
          const entry = findRibbonEntry(menus, id);
          if (entry?.kind !== 'item' || entry.popup !== 'presenter')
            runCommand(id, value, file);
          else if (!pausedRef.current || runsWhilePaused(source, id))
            askPresenter();
        }),
      source?.focus ?? null
    );
  }, [askPresenter, ribbon, runCommand]);
  const reportMenus = useCallback(
    (source: OfficeMenuSource | null) => {
      menuSourceRef.current = source;
      shareMenus();
      sendMenus();
    },
    [sendMenus, shareMenus]
  );
  const reportBannerAction = useCallback((action: number | 'close') => {
    if (revisionRef.current !== null)
      post({ action, revision: revisionRef.current, type: 'banner-action' });
  }, []);
  const reportRibbonLeft = useCallback(() => {
    if (revisionRef.current !== null)
      post({ revision: revisionRef.current, type: 'ribbon-focus' });
  }, []);
  const ribbonHost = useMemo(
    () => ({
      onBannerAction: reportBannerAction,
      onLeave: reportRibbonLeft,
      store: ribbon,
    }),
    [reportBannerAction, reportRibbonLeft, ribbon]
  );
  // The replica's state size once it held the room's document: the image
  // budget counts what the document grew since. An image picked before the
  // measure lands waits for it.
  const openedStateBytesRef = useRef<Promise<number> | null>(null);
  const reportReplica = useCallback(
    (replica: OfficeReplica | null) => {
      openedStateBytesRef.current = null;
      unsubscribeRef.current?.();
      replicaRef.current = replica;
      if (!replica) return;
      const revision = revisionRef.current,
        epoch = epochRef.current;
      // The XLSX replica refuses an update from its worker, later.
      const refused = (error: unknown) => {
        if (revision !== null)
          post({
            message: error instanceof Error ? error.message : String(error),
            revision,
            type: 'error',
          });
      };
      for (const update of pendingUpdates.current.splice(0))
        void Promise.resolve(replica.applyUpdate(update)).catch(refused);
      if (revision === null || epoch === null) return;
      unsubscribeRef.current = replica.onUpdate((update, origin) => {
        if (origin !== 'local') return;
        const bytes = update.slice().buffer;
        const capture = captureScopeRef.current?.() ?? true;
        post({ bytes, capture, epoch, revision, type: 'update' }, [bytes]);
      });
      // The XLSX replica answers from its worker, after the updates above.
      const opened = Promise.resolve(replica.encodeStateAsUpdate());
      const measured = opened.then((state) => state.byteLength);
      // A failed measure reaches the image that awaits it; unawaited it is
      // the refusal below's alone.
      measured.catch(() => undefined);
      openedStateBytesRef.current = measured;
      void opened.then((state) => {
        if (replicaRef.current !== replica) return;
        const bytes = state.slice().buffer;
        post({ bytes, epoch, revision, type: 'collaboration-ready' }, [bytes]);
        sendMenus();
      }, refused);
    },
    [sendMenus]
  );
  // The co-editors' cursors Capy sends, and this editor's to the room.
  const [cursors] = useState(() =>
    createCursorChannel((cursor) => {
      const revision = revisionRef.current;
      if (revision !== null) post({ cursor, revision, type: 'cursor' });
    })
  );
  cursorsRef.current = cursors;
  const collaboration = useMemo(
    () =>
      file?.initialUpdate && file.clientId
        ? {
            // The id the collaboration server assigned this session (Q213),
            // never 0 (the DOCX seed's client).
            clientId: file.clientId,
            cursors,
            initialUpdate: file.initialUpdate,
            onReplica: reportReplica,
            workerClientId: file.workerClientId,
          }
        : null,
    [
      cursors,
      file?.clientId,
      file?.initialUpdate,
      file?.workerClientId,
      reportReplica,
    ]
  );
  // An inserted image over the payer's plan cap, or over what the room may
  // still grow by, is shrunk first, and one older Office apps cannot open is
  // re-encoded; every edit load carries the cap and the budget
  // (officeProtocol). One that cannot shrink into the budget is refused.
  const imageMaxBytes = file?.imageMaxBytes;
  const growthBudgetBytes = file?.growthBudgetBytes;
  const fileFormat = file?.format;
  const prepareImage = useCallback(
    async (image: File) => {
      const replica = replicaRef.current;
      const measured = openedStateBytesRef.current;
      if (!replica || !measured) throw new ImageBudgetError();
      const opened = await measured;
      const now = (await replica.encodeStateAsUpdate()).byteLength;
      const room = imageRoom(fileFormat!, growthBudgetBytes!, now - opened);
      const cap = Math.min(imageMaxBytes!, room);
      if (cap <= 0) throw new ImageBudgetError();
      try {
        return await fitImage(image, cap, { office: true });
      } catch (error) {
        if (cap < imageMaxBytes! && error instanceof ImageTooLargeError)
          throw new ImageBudgetError(undefined, { cause: error });
        throw error;
      }
    },
    [fileFormat, growthBudgetBytes, imageMaxBytes]
  );
  // An XLSX save while the tab holds back its messages waits for the hold to
  // end, the editor drawn without it, then commits the open cell (Q688).
  const savesAfterHold = useRef(false);
  const holdEnded = useRef<(() => void)[]>([]);
  useEffect(() => {
    savesAfterHold.current = sending && fileFormat === 'xlsx';
    if (!savesAfterHold.current)
      for (const resolve of holdEnded.current.splice(0)) resolve();
  }, [fileFormat, sending]);

  useEffect(() => {
    let failScenarioExport = false;
    const armScenarioExport = () => {
      failScenarioExport = true;
    };
    if (import.meta.env.DEV && import.meta.env.VITE_USE_MSW !== 'false')
      window.addEventListener(
        'capy-scenario-export-failure',
        armScenarioExport
      );
    const receive = (event: MessageEvent<unknown>) => {
      if (
        event.source !== window.parent ||
        !parentOrigin ||
        event.origin !== parentOrigin
      )
        return;
      if (!isOfficeHostMessage(event.data)) return;
      void handleHostMessage(event.data).catch((error: unknown) => {
        if (revisionRef.current !== null)
          post({
            message: error instanceof Error ? error.message : String(error),
            revision: revisionRef.current,
            type: 'error',
          });
      });
    };
    const handleHostMessage = async (message: OfficeHostMessage) => {
      if (message.type === 'set-appearance') {
        // Selects Capy's role tokens imported in office-runtime.css.
        document.documentElement.dataset.style = message.style;
        document.documentElement.dataset.radius = message.radius;
        document.documentElement.dataset.theme = message.theme;
        document.documentElement.lang = message.locale;
        // The runtime's own copy and the editors' labels follow Capy's locale.
        setLocale(message.locale, { reload: false });
        setLocaleState(message.locale);
        setDark(
          THEMES.some((theme) => theme.value === message.theme && theme.isDark)
        );
        setNarrow(message.narrow);
        compactRef.current = message.compact;
        setCompact(message.compact);
        // Below lg, for CSS that keeps clear of Capy's floating tools button.
        document.documentElement.toggleAttribute('data-narrow', message.narrow);
        // On a frosted panel (office-runtime.css): see-through chrome and desk.
        document.documentElement.toggleAttribute(
          'data-frosted',
          message.frosted
        );
        setAppearance(true);
        return;
      }
      if (message.type === 'peers') {
        cursorsRef.current?.receive(message.peers);
        return;
      }
      if (message.type === 'fullscreen') {
        setHostFullscreen(message.active);
        return;
      }
      if (message.type === 'insert-picture') {
        insertPictureRef.current?.(
          new Uint8Array(message.bytes),
          message.name,
          message.link
        );
        return;
      }
      if (message.type === 'load') {
        const nextMode =
          message.mode === 'edit' && message.canEdit ? 'edit' : 'view';
        if (revisionRef.current !== null) return;
        officeMark('load-received', {
          bytes: message.bytes.byteLength,
          mode: nextMode,
        });
        // A head start for another format or mode is not used.
        if (message.format !== 'docx' || nextMode !== 'view')
          dropDocxViewerWorker();
        loadedAtRef.current = performance.now();
        revisionRef.current = message.revision;
        zoomSentRef.current = message.zoom;
        epochRef.current = message.collaboration?.epoch ?? null;
        if (message.ribbon) ribbonRef.current.restore(message.ribbon);
        pausedRef.current = pausedFor(canEditRef.current ?? message.canEdit);
        setReadOnly(pausedRef.current);
        setMode(nextMode);
        setCitation(message.citation ?? null);
        setFile({
          bytes: new Uint8Array(message.bytes),
          clientId: message.collaboration?.clientId,
          epoch: message.collaboration?.epoch,
          fileName: message.fileName,
          format: message.format,
          growthBudgetBytes: message.growthBudgetBytes,
          imageMaxBytes: message.imageMaxBytes,
          initialUpdate: message.collaboration
            ? new Uint8Array(message.collaboration.initialUpdate)
            : undefined,
          keep: nextMode === 'view' && message.keep === true,
          kept: nextMode === 'view' ? message.kept : undefined,
          revision: message.revision,
          workerClientId: message.collaboration?.workerClientId,
          zoom:
            message.zoom ??
            (message.format === 'docx' && compactRef.current
              ? 'fit'
              : undefined),
        });
        post({ mode: nextMode, revision: message.revision, type: 'mode' });
        return;
      }
      if (message.type === 'set-citation') {
        setCitation(message.citation);
        return;
      }
      if (message.type === 'set-banner') {
        ribbonRef.current.setBanner(message.banner);
        return;
      }
      // The tab line runs in every state: moving between tabs edits nothing.
      if (
        message.type === 'menu-command' &&
        ribbonRef.current.command(message.id)
      )
        return;
      if (message.type === 'menu-command') {
        runCommand(message.id, message.value);
        return;
      }
      if (message.type === 'render' && revisionRef.current !== null) {
        const revision = revisionRef.current;
        // A failed print is its own reply: the document stays open and usable.
        let rendered: Awaited<ReturnType<OfficeRenderer>>;
        try {
          if (message.kind === 'thumbnail') {
            // A list-card capture: drawn when the frame is next idle, from
            // what the engine holds (pending input stays the user's).
            const thumbnailer = thumbnailerRef.current;
            if (!thumbnailer) throw new Error('Nothing to capture');
            await idle();
            const page = await thumbnailer();
            rendered = page ? [page] : [];
          } else {
            const renderer = rendererRef.current;
            if (!renderer) throw new Error('Nothing to render yet');
            // As export: what is being typed reaches the pages first.
            await flush();
            rendered = await renderer(message.kind);
          }
        } catch {
          post({ id: message.id, revision, type: 'render-failed' });
          return;
        }
        const { pages, truncated } = Array.isArray(rendered)
          ? { pages: rendered, truncated: false }
          : rendered;
        post(
          { id: message.id, pages, revision, truncated, type: 'rendered' },
          pages.map((page) => page.bytes)
        );
        return;
      }
      if (message.type === 'position-request' && revisionRef.current !== null) {
        post({
          id: message.id,
          position: readPosition(),
          revision: revisionRef.current,
          type: 'position',
        });
        return;
      }
      if (message.type === 'set-position') {
        await positionerRef.current?.show?.(message.position);
        if (revisionRef.current !== null)
          post({
            id: message.id,
            position: readPosition(),
            revision: revisionRef.current,
            type: 'position',
          });
        return;
      }
      if (message.type === 'sending') {
        setSending(message.pending);
        return;
      }
      if (message.type === 'set-capabilities') {
        canEditRef.current = message.canEdit;
        pausedRef.current = pausedFor(message.canEdit);
        shareMenus();
        sendMenus();
        if (pausedRef.current) await flush();
        // The latest pause state: a message that came during the flush set it.
        setReadOnly(pausedRef.current);
        return;
      }
      if (message.type === 'update' && message.epoch === epochRef.current) {
        const update = new Uint8Array(message.bytes);
        // A refusal (the XLSX worker's comes later) is this message's error.
        if (replicaRef.current) await replicaRef.current.applyUpdate(update);
        else pendingUpdates.current.push(update);
        return;
      }
      if (
        message.type === 'flush' &&
        message.epoch === epochRef.current &&
        replicaRef.current &&
        revisionRef.current !== null
      ) {
        const replica = replicaRef.current;
        if (savesAfterHold.current)
          await new Promise<void>((resolve) => holdEnded.current.push(resolve));
        await flush();
        const state = await replica.encodeStateAsUpdate();
        const bytes = state.slice().buffer;
        post(
          {
            bytes,
            epoch: message.epoch,
            id: message.id,
            revision: revisionRef.current,
            type: 'flushed',
          },
          [bytes]
        );
        return;
      }
      // Pending input lands, as a press elsewhere in the editor lands it; an
      // editor still loading has none. Nobody asked to save here: input the
      // editor refuses stays its own error (a real Save still reports it).
      if (message.type === 'focus-left') {
        if (replicaRef.current) await flush().catch(() => {});
        return;
      }
      if (
        message.type === 'export' &&
        exporterRef.current &&
        revisionRef.current !== null
      ) {
        // A draft's rescue: a flush that can't finish (the editor's view gone
        // after a render error) doesn't stop it; the exporter says what it can do.
        await flush().catch(() => {});
        const revision = revisionRef.current;
        if (failScenarioExport) {
          failScenarioExport = false;
          throw new Error(
            'The document could not be exported. Your edits are still here.'
          );
        }
        void exporterRef
          .current()
          .then((exported) => {
            const bytes = exported.slice().buffer;
            post({ bytes, id: message.id, revision, type: 'exported' }, [
              bytes,
            ]);
          })
          .catch((error: unknown) =>
            post({
              message: error instanceof Error ? error.message : String(error),
              revision,
              type: 'error',
            })
          );
      }
    };
    const finishPointer = (event: PointerEvent) => {
      pointersRef.current.delete(event.pointerId);
      finishInteraction();
    };
    window.addEventListener('pointerup', finishPointer);
    window.addEventListener('pointercancel', finishPointer);
    window.addEventListener('message', receive);
    post({ type: 'initialized' });
    const stopInput = reportInput(() => post({ type: 'activity' }));
    return () => {
      stopInput();
      window.removeEventListener('pointerup', finishPointer);
      window.removeEventListener('pointercancel', finishPointer);
      window.removeEventListener('message', receive);
      window.removeEventListener(
        'capy-scenario-export-failure',
        armScenarioExport
      );
      unsubscribeRef.current?.();
    };
  }, []);

  const runtimeRevision = file?.revision;
  const reportError = useCallback(
    (value: Error) => {
      if (runtimeRevision === undefined) return;
      // A refused image leaves the document as it was: a notice for Capy.
      const notice =
        value instanceof ImageBudgetError
          ? 'image-budget'
          : value instanceof ImageTooLargeError
            ? 'image-too-large'
            : value instanceof ImageUnreadableError
              ? 'image-type'
              : null;
      if (notice) {
        post({ notice, revision: runtimeRevision, type: 'notice' });
        return;
      }
      post({
        message: value.message,
        revision: runtimeRevision,
        type: 'error',
      });
    },
    [runtimeRevision]
  );
  const reportCrash = useCallback(
    (value: Error) => {
      if (runtimeRevision === undefined) return;
      post({
        crashed: true,
        message: value.message,
        revision: runtimeRevision,
        type: 'error',
      });
    },
    [runtimeRevision]
  );
  const reportNotice = useCallback(
    (notice: OfficeNotice) => {
      if (runtimeRevision === undefined) return;
      post({ notice, revision: runtimeRevision, type: 'notice' });
    },
    [runtimeRevision]
  );
  // An XLSX face that failed keeps the browser's font with no error shown
  // (Q710 C), as does a DOCX font slice a server failed while editing (Q752
  // B, with a notice): Capy reports it to Sentry.
  const reportFontFailure = useCallback(
    (family: string, error: Error) => {
      if (runtimeRevision === undefined) return;
      post({
        family,
        message: error.message,
        revision: runtimeRevision,
        type: 'font-failed',
      });
    },
    [runtimeRevision]
  );
  const reportAnalysis = useCallback(
    (analysis: OfficeAnalysis) => {
      if (runtimeRevision === undefined) return;
      // Every caller reports once its first paint is done (DOCX View once
      // every page is in too), so the timings end there.
      const timings = {
        loadMs: Math.round(loadedAtRef.current),
        paintMs: Math.round(performance.now() - loadedAtRef.current),
      };
      post({ analysis, revision: runtimeRevision, timings, type: 'ready' });
    },
    [runtimeRevision]
  );
  const reportPainted = useCallback(
    (analysis: OfficeAnalysis) => {
      if (runtimeRevision === undefined) return;
      const timings = {
        loadMs: Math.round(loadedAtRef.current),
        paintMs: Math.round(performance.now() - loadedAtRef.current),
      };
      post({ analysis, revision: runtimeRevision, timings, type: 'painted' });
    },
    [runtimeRevision]
  );
  // A DOCX View laid the file out itself: the host keeps what it drew
  // (Q792 A); kept pages that failed to unpack go (Q892 A).
  const reportKeep = useCallback(
    (pages: ArrayBuffer) => {
      if (runtimeRevision === undefined) return;
      post({ pages, revision: runtimeRevision, type: 'keep' }, [pages]);
    },
    [runtimeRevision]
  );
  const reportDropKept = useCallback(() => {
    if (runtimeRevision === undefined) return;
    post({ revision: runtimeRevision, type: 'drop-kept' });
  }, [runtimeRevision]);

  // View mode downloads what it shows: the file's own bytes it opened.
  useEffect(() => {
    if (mode !== 'view' || !file) return;
    const bytes = file.bytes;
    exporterRef.current = async () => bytes;
    return () => {
      exporterRef.current = null;
    };
  }, [file, mode]);

  // Nothing until Capy's appearance arrives: before it the frame has no
  // theme tokens, font or locale, and would flash black system-font English.
  if (!file)
    return appearance ? (
      <PaneLoading message={m.files_office_runtime_loading_file()} />
    ) : null;

  // XLSX zooms by a number only; DOCX and PPTX may also fit.
  const zoom = typeof file.zoom === 'number' ? file.zoom : undefined;

  // Ctrl/Cmd+S and the editors' own Save; a paused editor saves nothing, as
  // its File › Save is disabled.
  const save = () => {
    if (!pausedRef.current)
      post({ revision: file.revision, type: 'checkpoint' });
  };

  return (
    <div
      className="office-editor-host"
      onBeforeInputCapture={(event) => {
        // Held until the editor is read-only (a composition begun before the
        // pause may finish: the pause flush waits for it). Then the editor
        // refuses text itself, and Find's field and the like take it.
        if (holding() && !composingRef.current) {
          event.preventDefault();
          event.stopPropagation();
        }
      }}
      onCompositionEndCapture={() => {
        composingRef.current = false;
        finishInteraction();
      }}
      onCompositionStartCapture={() => {
        if (pausedRef.current) return;
        composingRef.current = true;
        reportPending();
      }}
      onKeyDownCapture={(event) => {
        // A read-only editor takes its own keys (Tab and Escape included).
        if (holding() && !composingRef.current) {
          event.preventDefault();
          event.stopPropagation();
          return;
        }
        if (
          (event.ctrlKey || event.metaKey) &&
          event.key.toLowerCase() === 's'
        ) {
          event.preventDefault();
          event.stopPropagation();
          save();
        }
      }}
      onPointerCancelCapture={(event) => {
        pointersRef.current.delete(event.pointerId);
        finishInteraction();
      }}
      onPointerDownCapture={(event) => {
        if (holding()) {
          event.preventDefault();
          event.stopPropagation();
          return;
        }
        pointersRef.current.add(event.pointerId);
      }}
      onPointerUpCapture={(event) => {
        pointersRef.current.delete(event.pointerId);
        finishInteraction();
      }}
    >
      <Suspense
        fallback={<PaneLoading message={m.files_office_runtime_loading()} />}
      >
        {mode === 'edit' && collaboration ? (
          file.format === 'docx' ? (
            <DocxEditorHost
              bytes={file.bytes}
              citation={citation}
              collaboration={collaboration}
              colorMode={dark ? 'dark' : 'light'}
              compact={compact}
              initialZoom={file.zoom}
              locale={locale}
              onAnalysis={reportAnalysis}
              onError={reportError}
              onExporter={reportExporter}
              onFlusher={reportFlusher}
              onFontError={reportFontFailure}
              onMenus={reportMenus}
              onNotice={reportNotice}
              onPendingChange={reportHostPending}
              onPositioner={reportPositioner}
              onRenderer={reportRenderer}
              onSave={save}
              onThumbnailer={reportThumbnailer}
              onZoomChange={reportZoom}
              prepareImage={prepareImage}
              readOnly={readOnly}
              ribbon={ribbonHost}
            />
          ) : file.format === 'xlsx' ? (
            <EditorCrash onCrash={reportCrash}>
              <XlsxEditorHost
                bytes={file.bytes}
                citation={citation}
                collaboration={collaboration}
                compact={compact}
                fileName={file.fileName}
                initialZoom={zoom}
                locale={locale}
                onAnalysis={reportAnalysis}
                onExporter={reportExporter}
                onFlusher={reportFlusher}
                onFontError={reportFontFailure}
                onMenus={reportMenus}
                onNotice={reportNotice}
                onPendingChange={reportHostPending}
                onPositioner={reportPositioner}
                onRenderer={reportRenderer}
                onSave={save}
                onThumbnailer={reportThumbnailer}
                onZoomChange={reportZoom}
                readOnly={readOnly}
                ribbon={ribbonHost}
                sending={sending}
              />
            </EditorCrash>
          ) : (
            <EditorCrash onCrash={reportCrash}>
              <PptxEditorHost
                bytes={file.bytes}
                citation={citation}
                collaboration={collaboration}
                compact={compact}
                fileName={file.fileName}
                initialZoom={file.zoom}
                insertPictureRef={insertPictureRef}
                locale={locale}
                narrow={narrow}
                onAnalysis={reportAnalysis}
                onAskPresenter={askPresenter}
                onError={reportError}
                onExporter={reportExporter}
                onFlusher={reportFlusher}
                onLinkedPicture={reportLinkedPicture}
                onMenus={reportMenus}
                onNotice={reportNotice}
                onPendingChange={reportHostPending}
                onPositioner={reportPositioner}
                onPresentingChange={reportPresenting}
                onRenderer={reportRenderer}
                onSave={save}
                onThumbnailer={reportThumbnailer}
                onZoomChange={reportZoom}
                prepareImage={prepareImage}
                presentationFullscreen={presentationFullscreen}
                readOnly={readOnly}
                ribbon={ribbonHost}
              />
            </EditorCrash>
          )
        ) : file.format === 'docx' ? (
          <DocxViewer
            bytes={file.bytes}
            citation={citation}
            compact={compact}
            initialZoom={file.zoom}
            kept={file.kept}
            locale={locale}
            onAnalysis={reportAnalysis}
            onDropKept={reportDropKept}
            onError={reportError}
            onKeep={file.keep ? reportKeep : undefined}
            onMenus={reportMenus}
            onPainted={reportPainted}
            onPositioner={reportPositioner}
            onRenderer={reportRenderer}
            onThumbnailer={reportThumbnailer}
            onZoomChange={reportZoom}
          />
        ) : file.format === 'xlsx' ? (
          <XlsxViewer
            bytes={file.bytes}
            citation={citation}
            initialZoom={zoom}
            locale={locale}
            onAnalysis={reportAnalysis}
            onError={reportError}
            onFontError={reportFontFailure}
            onMenus={reportMenus}
            onPositioner={reportPositioner}
            onRenderer={reportRenderer}
            onThumbnailer={reportThumbnailer}
            onZoomChange={reportZoom}
          />
        ) : (
          <PptxViewer
            bytes={file.bytes}
            citation={citation}
            initialZoom={file.zoom}
            locale={locale}
            narrow={narrow}
            onAnalysis={reportAnalysis}
            onAskPresenter={askPresenter}
            onError={reportError}
            onLinkedPicture={reportLinkedPicture}
            onMenus={reportMenus}
            onPositioner={reportPositioner}
            onPresentingChange={reportPresenting}
            onRenderer={reportRenderer}
            onThumbnailer={reportThumbnailer}
            onZoomChange={reportZoom}
            presentationFullscreen={presentationFullscreen}
          />
        )}
      </Suspense>
    </div>
  );
}

/** A render error in the XLSX or PPTX editor (DOCX's editor catches its own):
 * the editor goes, and the host's strip asks to reload it (Q687). */
class EditorCrash extends Component<
  { children: ReactNode; onCrash: (error: Error) => void },
  { crashed: boolean }
> {
  state = { crashed: false };

  static getDerivedStateFromError() {
    return { crashed: true };
  }

  componentDidCatch(error: unknown) {
    console.error('Office editor render error', error);
    this.props.onCrash(
      error instanceof Error ? error : new Error(String(error))
    );
  }

  render() {
    return this.state.crashed ? null : this.props.children;
  }
}

function post(message: OfficeRuntimePayload, transfer: Transferable[] = []) {
  if (!parentOrigin) return;
  window.parent.postMessage(
    { ...message, version: OFFICE_PROTOCOL_VERSION },
    parentOrigin,
    transfer
  );
}

// The same page, opened by Capy as a PPTX presenter window, only hands itself over.
const presenterToken = presenterTokenFromUrl();
if (presenterToken) handOverPresenterWindow(presenterToken);
else {
  officeMark('runtime-boot');
  const hint = runtimeHintFromUrl();
  if (hint) prewarmRuntime(hint.format, hint.mode);
  createRoot(document.getElementById('root')!).render(<OfficeRuntime />);
}
