import { captureException } from '@sentry/react';
import { useCallback, useContext, useEffect, useRef, useState } from 'react';
import * as Y from 'yjs';
import { authHeaders } from '@/api/auth';
import type { SourceFile } from '@/api/types';
import { OfficeInsetContext } from '@/components/ui/floatingBarContext';
import { userToast } from '@/components/ui/userToast';
import { isHeld, useCollaborationHeld } from '@/features/collaboration/held';
import { frameInput } from '@/features/collaboration/idle';
import { RoomProvider } from '@/features/collaboration/roomProvider';
import { filmLinkFileId } from '@/features/films/filmLink';
import { getLocale, m } from '@/i18n';
import { errorCopy, unexpectedErrorId } from '@/lib/errors';
import { imageLimit } from '@/lib/fitImage';
import { PREF_KEYS, readPref, writePref } from '@/lib/localPrefs';
import { officeMark } from '@/lib/officeMarks';
import { dropKeptPages, keepPages } from '@/lib/sourceCache';
import { useMediaQuery } from '@/lib/useMediaQuery';
import { useFrosted, useTheme } from '@/theme/theme';
import { useFileMode } from './FileModeControl';
import { fileExt } from './fileUtils';
import {
  fitOfficeMenus,
  type OfficeBanner,
  type OfficeHeaderAction,
  type OfficeMenu,
  type OfficeRibbon,
  officeCommandNeeds,
  officeHostCommand,
} from './officeMenus';
import {
  isOutdatedOfficeRuntime,
  OFFICE_PROTOCOL_VERSION,
  type OfficeAnalysis,
  type OfficeCitation,
  type OfficeFormat,
  type OfficeHostMessage,
  type OfficeMode,
  type OfficeNotice,
  type OfficePosition,
  type OfficeRect,
  type OfficeRenderedPage,
  type OfficeZoom,
} from './officeProtocol';
import { isOfficeRuntimeMessage } from './officeRuntimeChecks';
import {
  getOfficeRuntimeConfig,
  openPresenterWindow,
  runtimeFrameUrl,
} from './officeRuntimeConfig';
import { finishOfficeEntry, takeOfficeGreeting } from './officeStartup';
import { printPages } from './printPages';
import { holdSource, takeSourceOpen } from './sourceOpen';
import { applyOwnUpdate } from './sourceState';
import {
  canEncodeWebp,
  captureOnOpen,
  createThumbnailCapture,
  NOT_DRAWN_YET,
  openedOn,
  type ThumbnailCapture,
  uploadThumbnail,
} from './thumbnailCapture';
import {
  type RoomFrames,
  SOURCE_IFRAME_ORIGIN,
  sessionReported,
  useSizeLimitView,
  useSourceSession,
} from './useSourceSession';

/** A view's part in a room swap (Epo 2026-10-22, OfficeFileView): it says
 * when a newer epoch replaced its saved session, and when it has settled
 * (ready, or failed) so it can take the screen. */
export interface OfficeSwap {
  /** Building hidden beside the replaced view: its status reads
   * Reconnecting until it takes the screen, offline and errors aside. */
  building: boolean;
  /** Its frame's reader position calls (null once it goes): the replaced
   * view's is read and the next view opens there. */
  onPosition: (position: OfficeViewPosition | null) => void;
  onReplaced: () => void;
  onSettled: () => void;
  /** The tab the view on screen has open: the next view opens on it. */
  ribbonTab: { current: string | null };
  /** The zoom the view on screen is at: the next view opens at it. */
  zoom: { current: OfficeZoom | undefined };
}

/** Both answer where the reader is once the frame says (null: no answer). */
export interface OfficeViewPosition {
  read: () => Promise<OfficePosition | null>;
  show: (position: OfficePosition) => Promise<OfficePosition | null>;
}

/** How long a frame may take to say where its reader is. */
const POSITION_WAIT_MS = 1000;

interface OfficeRuntimeOptions {
  canEdit: boolean;
  citation?: OfficeCitation;
  file: Pick<SourceFile, 'id' | 'name' | 'thumbnailNeeded'>;
  format: OfficeFormat;
  initialMode?: OfficeMode;
  /** A file outside the workspace's sources (a submission's .docx): its
   * bytes from its own link, in view only, with no source session. */
  load?: (signal: AbortSignal) => Promise<ArrayBuffer>;
  revision: number;
  swap?: OfficeSwap;
}

export function officeRuntimeKey(
  file: Pick<SourceFile, 'id'>,
  revision: number
): string {
  void revision;
  return file.id;
}

/** A DOCX View's own read (Q792 A, Q890 B): its bytes, the link's SHA-256
 * for them, the pages kept for them on this device, and whether the bytes
 * were checked against that SHA-256 (Q893 A). */
export interface ViewRead {
  bytes: ArrayBuffer;
  keep: boolean;
  kept: ArrayBuffer | null;
  sha: string;
}

/** What a View load of `bytes` hands its frame from the view's own read:
 * the kept pages, once, the SHA-256 the frame's pages are kept or dropped
 * under, and whether they are kept. Only the bytes that read gave get any (an
 * Edit export or an `own` load gets none), and only checked bytes are kept. */
export function viewLoadRecord(
  read: ViewRead | null,
  bytes: ArrayBuffer | null
) {
  const own = read && read.bytes === bytes ? read : null;
  const kept = own?.kept ?? undefined;
  if (own) own.kept = null;
  return { keep: !!(own?.sha && own.keep), kept, sha: own?.sha ?? '' };
}

/**
 * What a runtime replica that reported `replicaState` still lacks of `doc`.
 * The engines refuse a single incoming update above 64 MiB, so a large room is
 * never sent back whole.
 */
export function replicaCatchUp(doc: Y.Doc, replicaState: Uint8Array) {
  return Y.encodeStateAsUpdate(
    doc,
    Y.encodeStateVectorFromUpdate(replicaState)
  );
}

export function isCurrentOfficeRuntimeMessage(
  messageRevision: number,
  currentRevision: number
): boolean {
  return messageRevision === currentRevision;
}

/**
 * An XLSX bundled face the frame failed to load. The sheet keeps the
 * browser's font and shows nothing (Q710 C); Sentry hears which family. A
 * DOCX font slice a server failed while editing (Q752 B), by its face.
 */
export function reportOfficeFontFailure(
  format: OfficeFormat,
  family: string,
  message: string
) {
  // Only bundled families load, so the tag stays a short list.
  captureException(
    new Error(
      format === 'docx'
        ? 'A DOCX font slice failed to load'
        : 'An XLSX font failed to load'
    ),
    {
      extra: { cause: message },
      tags: { component: 'office-font', family },
    }
  );
}

/**
 * A strip's click from the frame. It counts only with the user's gesture: a
 * compromised frame could otherwise raise a strip and fire Download draft or
 * Reload by itself (a click in the frame activates this page too).
 */
export function frameBannerAction(
  action: number | 'close',
  run: ((action: number | 'close') => void) | null,
  activation: { isActive: boolean } | undefined = navigator.userActivation
) {
  if (activation?.isActive) run?.(action);
}

const isBoolean = (value: unknown): value is boolean =>
  typeof value === 'boolean';

export function useOfficeRuntime({
  canEdit,
  citation,
  file,
  format,
  initialMode = 'view',
  load,
  revision,
  swap,
}: OfficeRuntimeOptions) {
  const loadRef = useRef(load);
  loadRef.current = load;
  const swapRef = useRef(swap);
  swapRef.current = swap;
  const citationRef = useRef(citation);
  citationRef.current = citation;
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const config = useRef(getOfficeRuntimeConfig()).current;
  const { radius, style, theme } = useTheme();
  const centreFrosted = useFrosted('center');
  const reportInset = useContext(OfficeInsetContext);
  const narrow = !useMediaQuery('(min-width: 1024px)');
  const compact = !useMediaQuery('(min-width: 768px)');
  const [mode, setMode] = useFileMode(canEdit, initialMode);
  // Entering Edit opens on Home (Q665); only a swap within Edit keeps the tab.
  useEffect(() => {
    if (mode === 'view' && swapRef.current)
      swapRef.current.ribbonTab.current = null;
  }, [mode]);
  const [joined, setJoined] = useState(mode === 'edit');
  const [frameGeneration, setFrameGeneration] = useState(0);
  const [frameLoaded, setFrameLoaded] = useState(false);
  const [frameBoot, setFrameBoot] = useState(0);
  const [viewBytes, setViewBytes] = useState<ArrayBuffer | null>(null);
  // A DOCX View's own read, until a load hands its kept pages over.
  const viewOpenRef = useRef<ViewRead | null>(null);
  // The SHA-256 of the bytes the frame shows in DOCX View ('' for anything
  // else), and whether the host keeps what the frame draws under it.
  const keptShaRef = useRef('');
  const keepRef = useRef(false);
  const [analysis, setAnalysis] = useState<OfficeAnalysis | null>(null);
  const [error, setError] = useState<string | null>(config.error);
  // A failed view read's trace id, which the error panel shows.
  const [errorId, setErrorId] = useState<string | null>(null);
  const [outdated, setOutdated] = useState(false);
  // The runtime's menu bar and header actions; each frame sends its own.
  const [menus, setMenus] = useState<{
    ribbon?: OfficeRibbon;
    menus: OfficeMenu[];
    actions: OfficeHeaderAction[];
  } | null>(null);
  const menusRef = useRef(menus);
  menusRef.current = menus;
  // The strip drawn under the ribbon: its clicks come back to the host's.
  const bannerSent = useRef('');
  const bannerActionRef = useRef<((action: number | 'close') => void) | null>(
    null
  );
  // A PPTX show is on: the frame covers the page.
  const [presenting, setPresenting] = useState(false);
  // The frame and a slide's film: what a show's full screen takes.
  const stageRef = useRef<HTMLDivElement>(null);
  // A slide picture's film playing over it (todo-pptx-films.md).
  const [slideFilm, setSlideFilm] = useState<{
    fileId: string;
    rect: OfficeRect;
  } | null>(null);
  // Insert › Manim film's picker is open.
  const [filmPicker, setFilmPicker] = useState(false);
  const [replicaReady, setReplicaReady] = useState(false);
  const [leaving, setLeaving] = useState(false);
  // The room turned read-only (a storage or frozen refusal): the session
  // discarded its unsaved edits, and the frame reloads in view mode with the
  // file's own bytes. The join ends once the frame reports its replica ready.
  const source = useSourceSession(
    file.id,
    joined,
    () => {
      setJoined(false);
      initializedFrame.current = -1;
      setFrameLoaded(false);
      setFrameGeneration((value) => value + 1);
      setPresenting(false);
      setViewBytes(null);
      setAnalysis(null);
      setMode('view');
    },
    replicaReady
  );
  // The maintenance pause refused editing before the room opened: drop to
  // view instead. The frame was never loaded for editing, so view mode loads
  // into the same frame.
  const pausedAtOpen = source.paused && !source.doc;
  useEffect(() => {
    if (mode !== 'edit' || !pausedAtOpen) return;
    setJoined(false);
    setMode('view');
  }, [mode, pausedAtOpen, setMode]);
  // An edit open stopped at the file's size limit drops to view.
  const sizeLimited = useSizeLimitView(
    source.atSizeLimit,
    mode === 'edit',
    () => {
      setJoined(false);
      setMode('view');
    }
  );
  const sourceRef = useRef(source);
  sourceRef.current = source;
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const revisionRef = useRef(revision);
  // The zoom the file was last shown at, kept (not stored) while it stays
  // open: the next frame, for View or Edit, after a reload or a swap, opens
  // at it.
  const zoomRef = useRef<OfficeZoom | undefined>(swap?.zoom.current);
  const [notices] = useState(() =>
    officeNotices((title) => userToast({ title, variant: 'warning' }))
  );
  const publishedRevision = useRef(revision);
  const initializedFrame = useRef(-1);
  // The frame's editor before it reports ready, once ready, or failed before
  // that (a face failing as the file opens): a later save never clears that
  // failure's error (Q781 A).
  const frameOpen = useRef<'opening' | 'ready' | 'failed'>('opening');
  // DOCX View's first `painted` since the frame initialized: it comes again
  // as the page count grows, marked once.
  const paintedMarked = useRef(false);
  // Renders asked of a view before every page is in: their time limit starts
  // at `ready` (Q804 A).
  const readyWaiters = useRef(new Set<() => void>());
  // A View frame showing the file: its card is drawn once if Go says it is
  // needed (`thumbnailNeeded`).
  const [viewShown, setViewShown] = useState(false);
  // The frame whose editor failed to render (Q687): its strip offers Reload.
  const [crashedFrame, setCrashedFrame] = useState<number | null>(null);
  // The source document the frame was loaded with: a frame still showing an
  // earlier one (an in-place restart swaps it on the next render) is never
  // made editable.
  const frameDoc = useRef<Y.Doc | null>(null);
  const sourceDocument = useRef<Y.Doc | undefined>(undefined);
  const frameRequests = useRef(
    new Map<
      string,
      { resolve: (bytes: ArrayBuffer) => void; reject: (error: Error) => void }
    >()
  );
  // Position requests waiting for their frame's answer (a room swap).
  const positionRequests = useRef(
    new Map<string, (position: OfficePosition | null) => void>()
  );
  // An edit frame's list-card capture, fed its local edits.
  const captureRef = useRef<ThumbnailCapture | null>(null);
  const renderRequests = useRef(
    new Map<
      string,
      {
        resolve: (rendered: Rendered) => void;
        reject: (error: Error) => void;
      }
    >()
  );
  const post = useCallback(
    (message: OfficeHostMessage, transfer: Transferable[] = []) =>
      iframeRef.current?.contentWindow?.postMessage(
        message,
        config.origin,
        transfer
      ),
    [config.origin]
  );
  // Focus moving from an editing runtime to another part of Capy (chat,
  // sidebar, header) ends an open cell edit there. Capy's own window gets
  // `focus` when focus comes back to its document from the frame; an app or
  // browser-tab switch and the return from one leave focus in the frame and
  // send nothing, so the edit stays open for the next key (Excel and Sheets).
  const frameLoadedRef = useRef(frameLoaded);
  frameLoadedRef.current = frameLoaded;
  useEffect(() => {
    const returned = (event: FocusEvent) => {
      if (
        event.target !== window ||
        modeRef.current !== 'edit' ||
        !frameLoadedRef.current
      )
        return;
      post({ type: 'focus-left', version: OFFICE_PROTOCOL_VERSION });
    };
    window.addEventListener('focus', returned);
    return () => window.removeEventListener('focus', returned);
  }, [post]);

  // Office views open in the centre panel: while it frosts over a shown page
  // frame, the runtime's chrome lets the frost through. A show covers the
  // page, so it stays opaque.
  const frosted = centreFrosted && !presenting;
  // Before the load below, and again whenever the runtime document boots: the
  // runtime paints in Capy's theme from the start.
  useEffect(() => {
    if (frameLoaded)
      post({
        compact,
        frosted,
        locale: getLocale() === 'zh' ? 'zh' : 'en',
        narrow,
        radius,
        style,
        theme,
        type: 'set-appearance',
        version: OFFICE_PROTOCOL_VERSION,
      });
  }, [
    compact,
    frameBoot,
    frameLoaded,
    frosted,
    narrow,
    post,
    radius,
    style,
    theme,
  ]);
  useEffect(() => {
    if (frameLoaded)
      post({
        citation: citation ?? null,
        type: 'set-citation',
        version: OFFICE_PROTOCOL_VERSION,
      });
  }, [citation, frameLoaded, post]);
  const request = useCallback(
    (kind: 'flush' | 'export') =>
      new Promise<ArrayBuffer>((resolve, reject) => {
        const id = crypto.randomUUID();
        const clear = frameRequestLimit(() => {
          frameRequests.current.delete(id);
          reject(new Error(m.source_edit_save_failed()));
        });
        frameRequests.current.set(id, {
          reject: (error) => {
            clear();
            reject(error);
          },
          resolve: (bytes) => {
            clear();
            resolve(bytes);
          },
        });
        if (kind === 'flush') {
          const epoch = sourceRef.current.session?.epoch;
          if (epoch === undefined) {
            frameRequests.current.delete(id);
            reject(new Error(m.source_edit_session_changed()));
            return;
          }
          post({ epoch, id, type: 'flush', version: OFFICE_PROTOCOL_VERSION });
        } else post({ id, type: 'export', version: OFFICE_PROTOCOL_VERSION });
      }),
    [post]
  );
  const checkpoint = useCallback(async () => {
    await sourceRef.current.save();
  }, [request]);

  // A save that went through supersedes an earlier editing error, not the
  // error of an editor that failed to open.
  useEffect(() => {
    if (
      mode === 'edit' &&
      source.status === 'saved' &&
      frameOpen.current !== 'failed'
    )
      setError(null);
  }, [mode, source.status]);

  useEffect(() => {
    source.flushHandler.current =
      mode === 'edit'
        ? async (pause = false) => {
            if (pause)
              post({
                canEdit: false,
                type: 'set-capabilities',
                version: OFFICE_PROTOCOL_VERSION,
              });
            await request('flush');
          }
        : async () => {};
    return () => {
      source.flushHandler.current = null;
    };
  }, [mode, request, source.flushHandler, post]);

  useEffect(() => {
    const doc = source.doc;
    if (!doc) return;
    if (sourceDocument.current && sourceDocument.current !== doc) {
      setFrameLoaded(false);
      setFrameGeneration((value) => value + 1);
      setPresenting(false);
      setAnalysis(null);
      setError(null);
    }
    sourceDocument.current = doc;
  }, [source.doc]);

  useEffect(() => {
    const changed = publishedRevision.current !== revision;
    publishedRevision.current = revision;
    if (!changed || mode !== 'view') return;
    revisionRef.current = revision;
    setFrameLoaded(false);
    setFrameGeneration((value) => value + 1);
    setPresenting(false);
    setViewBytes(null);
    setAnalysis(null);
    setError(config.error);
    setErrorId(null);
  }, [revision, mode, config.error]);

  // Reload after the editor failed to render: a new frame opens the editor
  // again on the same session, so nothing synced is lost.
  const reopenEditor = () => {
    initializedFrame.current = -1;
    setFrameLoaded(false);
    setFrameGeneration((value) => value + 1);
    setError(null);
    setErrorId(null);
  };

  const retryView = () => {
    if (mode !== 'view') return;
    initializedFrame.current = -1;
    setFrameLoaded(false);
    setFrameGeneration((value) => value + 1);
    setPresenting(false);
    setViewBytes(null);
    setAnalysis(null);
    setError(config.error);
    setErrorId(null);
  };

  // The route started this file's open (sourceOpen.ts) unless a view shows it.
  useEffect(() => holdSource(file.id), [file.id]);

  // View mode opens the file's own bytes, read through its link as a PDF
  // view reads them (Epo 2026-11-30).
  useEffect(() => {
    if (mode !== 'view' || viewBytes || config.error) return;
    const controller = new AbortController();
    const own = loadRef.current;
    if (own) {
      void own(controller.signal)
        .then((bytes) => {
          if (!controller.signal.aborted) setViewBytes(bytes);
        })
        .catch((value: unknown) => {
          if (controller.signal.aborted) return;
          setError(errorCopy(value, m.error_file_body()));
          setErrorId(unexpectedErrorId(value));
        });
      return () => controller.abort();
    }
    void takeSourceOpen(file.id, 'view', controller.signal)
      .then(async ({ base, checked, kept, sha }) => {
        // The link named the SHA-256: a DOCX's kept pages are read beside
        // the bytes, never before the link answers (Q876 A).
        const docx = format === 'docx' && sha !== '';
        const [{ buffer: bytes }, pages, keep] = await Promise.all([
          base,
          docx ? kept() : null,
          docx && checked,
        ]);
        if (controller.signal.aborted) return;
        if (pages) officeMark('kept-read', { bytes: pages.byteLength });
        viewOpenRef.current = {
          bytes,
          keep,
          kept: pages,
          sha: docx ? sha : '',
        };
        setViewBytes(bytes);
      })
      .catch((value: unknown) => {
        if (controller.signal.aborted) return;
        setError(errorCopy(value, m.error_file_body()));
        setErrorId(unexpectedErrorId(value));
      });
    return () => controller.abort();
  }, [
    file.id,
    format,
    revision,
    mode,
    config.error,
    viewBytes,
    frameGeneration,
  ]);

  useEffect(() => {
    if (!frameLoaded || initializedFrame.current === frameGeneration) return;
    if (
      mode === 'edit' &&
      (!source.doc ||
        !source.session ||
        !source.bytes ||
        (!source.synced && source.status !== 'recovery' && !source.outdated))
    )
      return;
    if (mode === 'view' && !viewBytes) return;
    const bytes =
      mode === 'edit' ? source.bytes!.slice().buffer : viewBytes!.slice(0);
    // The load says whether the host keeps what the frame draws, so a frame
    // whose record would go builds none (Q894 A).
    const view = viewLoadRecord(
      mode === 'view' ? viewOpenRef.current : null,
      viewBytes
    );
    const kept = view.kept;
    keptShaRef.current = view.sha;
    keepRef.current = view.keep;
    const keep = view.sha ? view.keep : undefined;
    // Copy-only recovery joins no room and never writes, so a DOCX layout
    // worker there takes a local id instead of the room's (Q427).
    const workerClientId =
      format === 'docx'
        ? source.status === 'recovery'
          ? crypto.getRandomValues(new Uint32Array(1))[0] || 1
          : source.workerClientId
        : undefined;
    const collaboration =
      mode === 'edit'
        ? {
            // The id the room assigned this session (Q213): the editor
            // writes under it.
            clientId: source.doc!.clientID,
            epoch: source.session!.epoch,
            initialUpdate: Y.encodeStateAsUpdate(source.doc!).slice().buffer,
            workerClientId,
          }
        : undefined;
    const imageMaxBytes =
      mode === 'edit' ? source.session!.imageMaxBytes : undefined;
    const growthBudgetBytes =
      mode === 'edit' ? source.session!.growthBudgetBytes : undefined;
    initializedFrame.current = frameGeneration;
    // An Office edit session always names the payer's image cap and the
    // room's growth budget, and a DOCX one its layout worker's client id
    // (Q219); without them the editor cannot open, so it fails here instead
    // of hanging or writing under an id the room refuses.
    if (
      mode === 'edit' &&
      (!(
        imageMaxBytes &&
        imageMaxBytes > 0 &&
        growthBudgetBytes !== undefined
      ) ||
        (format === 'docx' && !workerClientId))
    ) {
      frameOpen.current = 'failed';
      setError(m.error_file_body());
      return;
    }
    frameDoc.current = mode === 'edit' ? source.doc! : null;
    officeMark('load-posted', {
      bytes: bytes.byteLength,
      initialUpdateBytes: collaboration?.initialUpdate.byteLength ?? 0,
      mode,
    });
    post(
      {
        bytes,
        canEdit,
        citation: citationRef.current,
        collaboration,
        fileName: file.name,
        format,
        growthBudgetBytes,
        imageMaxBytes,
        keep,
        kept,
        mode,
        revision: revisionRef.current,
        ribbon:
          mode === 'edit'
            ? {
                collapsed: readPref(
                  PREF_KEYS.officeRibbonCollapsed,
                  false,
                  isBoolean
                ),
                tab: swapRef.current?.ribbonTab.current ?? null,
              }
            : undefined,
        type: 'load',
        version: OFFICE_PROTOCOL_VERSION,
        zoom: zoomRef.current,
      },
      [bytes, collaboration?.initialUpdate, kept].filter(
        (item): item is ArrayBuffer => !!item
      )
    );
  }, [
    frameLoaded,
    frameGeneration,
    frameBoot,
    mode,
    source.doc,
    source.session,
    source.bytes,
    source.synced,
    source.status,
    source.workerClientId,
    viewBytes,
    canEdit,
    file.name,
    format,
    post,
  ]);

  // The load carries the raw canEdit; this narrows it to the session's pauses.
  const editable =
    canEdit &&
    !source.handoff &&
    !source.replaced &&
    !source.offlineLimit &&
    !source.outdated &&
    !source.draftsSending &&
    source.status !== 'recovery' &&
    // `connecting` pauses only before the first sync: the document exists
    // only from then (each session start clears it), and the first save
    // receipt is not waited for.
    (mode !== 'edit' || (!!source.doc && !source.discarding));
  // A capture uploads only what the room has (saved) while the user may edit.
  const captureAllowed = useRef<() => boolean>(() => false);
  captureAllowed.current = () => editable && source.status === 'saved';
  const sending = useCollaborationHeld();
  // After the load above, and again whenever the runtime document boots. A
  // paused editor shows its content read-only, for selecting and copying.
  useEffect(() => {
    if (frameLoaded)
      post({
        canEdit: frameCanEdit({
          current: mode !== 'edit' || frameDoc.current === source.doc,
          editable,
          format,
          sending,
        }),
        type: 'set-capabilities',
        version: OFFICE_PROTOCOL_VERSION,
      });
  }, [
    editable,
    format,
    frameBoot,
    frameLoaded,
    mode,
    post,
    sending,
    source.doc,
  ]);

  const frames = source.frames;
  // The co-editors' cursors (Epo 2026-10-20), and this editor's gone when it
  // leaves Edit.
  const cursors = source.cursors;
  useEffect(() => {
    if (!frameLoaded || mode !== 'edit') return;
    const stop = cursors.subscribe((peers) =>
      post({ peers, type: 'peers', version: OFFICE_PROTOCOL_VERSION })
    );
    return () => {
      stop();
      cursors.set(null);
    };
  }, [cursors, frameBoot, frameLoaded, mode, post]);

  useEffect(() => {
    if (frameLoaded && mode === 'edit')
      post({
        pending: sending,
        type: 'sending',
        version: OFFICE_PROTOCOL_VERSION,
      });
  }, [frameBoot, frameLoaded, mode, post, sending]);

  useEffect(() => {
    const doc = source.doc;
    if (!doc || mode !== 'edit' || !source.session) return;
    const epoch = source.session.epoch;
    const deliver = (update: Uint8Array) => {
      // Not this editor's own edit: a capture drawn before it is stale.
      captureRef.current?.remote();
      const bytes = update.slice().buffer;
      post({ bytes, epoch, type: 'update', version: OFFICE_PROTOCOL_VERSION }, [
        bytes,
      ]);
    };
    return deliverToEngine(doc, format, frames, deliver);
  }, [format, frames, source.doc, source.session, mode, post]);

  /**
   * A `popup: 'presenter'` command: opens the presenter window from the
   * click Capy got (in its header, or in the frame, whose activation reaches
   * Capy), after telling the runtime the token to expect; '' when blocked.
   */
  const openPresenter = useCallback(
    (id: string) => {
      const send = (value: string) =>
        post({
          id,
          type: 'menu-command',
          value,
          version: OFFICE_PROTOCOL_VERSION,
        });
      const token = crypto.randomUUID();
      send(token);
      if (!openPresenterWindow(config.origin, token)) send('');
    },
    [config.origin, post]
  );

  useEffect(() => {
    const receive = (event: MessageEvent<unknown>) => {
      if (
        event.origin !== config.origin ||
        event.source !== iframeRef.current?.contentWindow
      )
        return;
      if (isOutdatedOfficeRuntime(event.data)) {
        setOutdated(true);
        return;
      }
      if (!isOfficeRuntimeMessage(event.data)) return;
      const message = event.data,
        active = sourceRef.current;
      if (message.type === 'initialized') {
        officeMark('runtime-initialized');
        notices.frame();
        frameOpen.current = 'opening';
        paintedMarked.current = false;
        setReplicaReady(false);
        setMenus(null);
        bannerSent.current = '';
        setPresenting(false);
        setSlideFilm(null);
        // a still picked for the frame that left would land nowhere
        setFilmPicker(false);
        // A show's full screen doesn't outlive the frame that ran it.
        if (holdsFullscreen(stageRef.current))
          void document.exitFullscreen().catch(() => undefined);
        initializedFrame.current = -1;
        setFrameLoaded(true);
        setFrameBoot((value) => value + 1);
        return;
      }
      if (message.type === 'activity') {
        frameInput();
        return;
      }
      if (!isCurrentOfficeRuntimeMessage(message.revision, revisionRef.current))
        return;
      if (message.type === 'dirty') {
        active.pendingInput(message.dirty);
        return;
      }
      if (message.type === 'cursor') {
        if (modeRef.current === 'edit') active.cursors.set(message.cursor);
        return;
      }
      if (message.type === 'presenting') {
        setPresenting(message.presenting);
        setSlideFilm(null);
        // A show the frame started (a key there): its activation reaches
        // Capy's window. One from Present already asked in its click.
        if (message.presenting) enterFullscreen(stageRef.current);
        else if (holdsFullscreen(stageRef.current))
          void document.exitFullscreen().catch(() => undefined);
        return;
      }
      if (message.type === 'request-fullscreen') {
        enterFullscreen(stageRef.current);
        return;
      }
      if (message.type === 'linked-picture') {
        const fileId = filmLinkFileId(message.url, window.location.origin);
        const frame = iframeRef.current;
        // The frame parses hostile files: its box is kept inside the frame.
        const rect = frame && clampRect(message.rect, frame);
        setSlideFilm(fileId && rect ? { fileId, rect } : null);
        return;
      }
      if (message.type === 'linked-picture-close') {
        setSlideFilm(null);
        return;
      }
      if (message.type === 'bottom-inset') {
        // No taller than the frame: a hostile document cannot push the tools
        // button off the page.
        const frame = iframeRef.current;
        if (frame) reportInset?.(Math.min(message.inset, frame.clientHeight));
        return;
      }
      if (message.type === 'zoom') {
        keepZoom(message.zoom, zoomRef, swapRef.current);
        return;
      }
      if (message.type === 'open-presenter') {
        openRequestedPresenter(menusRef.current, message.id, openPresenter);
        return;
      }
      if (message.type === 'menus') {
        setMenus({
          actions: message.actions,
          menus: fitOfficeMenus(message.menus),
          ribbon: message.ribbon,
        });
        // The view on screen's: one building hidden hasn't been seen yet.
        if (message.ribbon && !swapRef.current?.building) {
          if (swapRef.current && message.ribbon.tab)
            swapRef.current.ribbonTab.current = message.ribbon.tab;
          // Q674: one choice per device, in Capy because the frame is sandboxed.
          if (
            readPref(PREF_KEYS.officeRibbonCollapsed, false, isBoolean) !==
            message.ribbon.collapsed
          )
            writePref(
              PREF_KEYS.officeRibbonCollapsed,
              message.ribbon.collapsed
            );
        }
        return;
      }
      if (message.type === 'banner-action') {
        frameBannerAction(message.action, bannerActionRef.current);
        return;
      }
      if (message.type === 'ribbon-focus') {
        // Only from a frame the user is in: it can't take the focus otherwise.
        if (document.activeElement === iframeRef.current)
          document
            .querySelector<HTMLElement>(
              '[role="tablist"] [data-testid^="office-tab-"][tabindex="0"]'
            )
            ?.focus();
        return;
      }
      if (message.type === 'position') {
        positionRequests.current.get(message.id)?.(message.position);
        return;
      }
      if (message.type === 'rendered') {
        renderRequests.current.get(message.id)?.resolve(message);
        renderRequests.current.delete(message.id);
        return;
      }
      if (message.type === 'render-failed') {
        // The pages could not be drawn; the document is unaffected.
        renderRequests.current
          .get(message.id)
          ?.reject(new Error('render-failed'));
        renderRequests.current.delete(message.id);
        return;
      }
      // DOCX View laid the file out itself: what it drew is kept on this
      // device for the bytes it shows (Q792 A), or kept pages failed to
      // unpack and go (Q892 A).
      if (message.type === 'keep') {
        if (keptShaRef.current && keepRef.current)
          void keepPages(keptShaRef.current, new Uint8Array(message.pages));
        return;
      }
      if (message.type === 'drop-kept') {
        if (keptShaRef.current) void dropKeptPages(keptShaRef.current);
        return;
      }
      // DOCX View's first pages are up: the skeleton goes and the page count
      // shows before the rest are in (`ready`), growing as they come.
      if (
        message.type === 'painted' ||
        message.type === 'ready' ||
        message.type === 'error'
      )
        finishOfficeEntry(file.id);
      if (message.type === 'painted') {
        if (!paintedMarked.current) officeMark('painted');
        paintedMarked.current = true;
        setAnalysis(message.analysis);
        return;
      }
      if (message.type === 'ready') {
        officeMark('ready');
        if (frameOpen.current === 'opening') frameOpen.current = 'ready';
        if (modeRef.current === 'view') setViewShown(true);
        for (const start of readyWaiters.current) start();
        readyWaiters.current.clear();
        setAnalysis(message.analysis);
        // Edit frames report ready too (for their timings); their errors stay.
        if (modeRef.current === 'view') {
          setError(null);
          setErrorId(null);
        }
        return;
      }
      if (message.type === 'notice') {
        // Notices come from an edit frame, which loads only with the payer's
        // image cap; without one (no edit session) there is nothing to word.
        const imageMaxBytes = active.session?.imageMaxBytes;
        if (imageMaxBytes) notices.show(message.notice, imageMaxBytes);
        return;
      }
      if (message.type === 'font-failed') {
        reportOfficeFontFailure(format, message.family, message.message);
        return;
      }
      if (message.type === 'error') {
        if (frameOpen.current === 'opening') frameOpen.current = 'failed';
        // The runtime's own text is English engine detail; the host owns copy.
        if (message.crashed) {
          // The ribbon went with the editor, which sends no more menus: the
          // host draws its strips again.
          setMenus((current) => current && { ...current, ribbon: undefined });
          setCrashedFrame(initializedFrame.current);
          setError(m.files_office_crashed());
        } else setError(m.error_file_body());
        for (const waiters of [frameRequests, renderRequests]) {
          for (const waiter of waiters.current.values())
            waiter.reject(new Error(message.message));
          waiters.current.clear();
        }
        return;
      }
      if (message.type === 'collaboration-ready') {
        officeMark('collaboration-ready');
        setReplicaReady(true);
        // A newly opened DOCX or XLSX editor takes the focus (it waits for
        // its frame to get it) unless Capy's focus is somewhere it keeps (the
        // chat box, an open dialog or menu; Q690).
        if (
          (format === 'docx' || format === 'xlsx') &&
          !keepsFocus(document.activeElement)
        )
          iframeRef.current?.focus({ preventScroll: true });
      }
      if (
        message.type === 'update' ||
        message.type === 'collaboration-ready' ||
        message.type === 'flushed'
      ) {
        if (
          !active.doc ||
          message.epoch !== active.session?.epoch ||
          active.status === 'recovery'
        )
          return;
        const replicaUpdate = new Uint8Array(message.bytes);
        // The editor writes under this document's client id (Q213).
        applyOwnUpdate(active.doc, replicaUpdate, SOURCE_IFRAME_ORIGIN);
        if (message.type === 'update' && message.capture)
          captureRef.current?.edited();
        if (message.type === 'collaboration-ready') {
          const bytes = replicaCatchUp(active.doc, replicaUpdate).slice()
            .buffer;
          post(
            {
              bytes,
              epoch: message.epoch,
              type: 'update',
              version: OFFICE_PROTOCOL_VERSION,
            },
            [bytes]
          );
        }
        if (message.type === 'flushed') {
          frameRequests.current.get(message.id)?.resolve(message.bytes);
          frameRequests.current.delete(message.id);
        }
        return;
      }
      if (message.type === 'exported') {
        frameRequests.current.get(message.id)?.resolve(message.bytes);
        frameRequests.current.delete(message.id);
        return;
      }
      if (message.type === 'checkpoint' || message.type === 'save')
        void checkpoint().catch((value: unknown) => {
          if (!sessionReported(value))
            setError(errorCopy(value, m.source_edit_save_failed()));
        });
    };
    window.addEventListener('message', receive);
    const frame = iframeRef.current;
    const greeting = frame && takeOfficeGreeting(frame);
    if (greeting) receive(greeting);
    return () => window.removeEventListener('message', receive);
  }, [config.origin, post, checkpoint, openPresenter, reportInset, file.id]);

  const downloadDraft = useCallback(async () => {
    saveBlob(new Blob([await request('export')]), file.name);
  }, [file.name, request]);

  const render = useCallback(
    (kind: 'print' | 'png' | 'thumbnail') =>
      new Promise<Rendered>((resolve, reject) => {
        const id = crypto.randomUUID();
        const clear = renderLimit(
          () => {
            renderRequests.current.delete(id);
            reject(new Error(m.error_generic_body()));
          },
          modeRef.current === 'view' && frameOpen.current === 'opening'
            ? readyWaiters.current
            : null
        );
        renderRequests.current.set(id, {
          reject: (error) => {
            clear();
            reject(error);
          },
          resolve: (rendered) => {
            clear();
            resolve(rendered);
          },
        });
        post({ id, kind, type: 'render', version: OFFICE_PROTOCOL_VERSION });
      }),
    [post]
  );

  // Once the editor holds the document, a card older than it (Go's
  // `thumbnailStale`) is captured, once per session read.
  const held = replicaReady ? source.session : null;
  const heldRef = useRef(held);
  heldRef.current = held;
  const staleSeen = useRef(new WeakSet<object>());
  useEffect(() => {
    if (held && captureRef.current)
      openedOn(captureRef.current, held, staleSeen.current);
  }, [held]);

  // A View open whose card is missing, from before 480 px cards or older
  // than the saved document draws page 1 once, at idle (Epo 2026-12-08):
  // files are view-only, so no edit would ever capture it.
  const renderRef = useRef(render);
  renderRef.current = render;
  const cardDrawn = useRef(false);
  const cancelCard = useRef<(() => void) | null>(null);
  useEffect(() => {
    if (!(viewShown && mode === 'view' && file.thumbnailNeeded)) return;
    if (cardDrawn.current) return;
    cardDrawn.current = true;
    cancelCard.current = captureOnOpen(
      { fileId: file.id },
      async () => (await renderRef.current('thumbnail')).pages[0]?.bytes ?? null
    );
  }, [file.id, file.thumbnailNeeded, mode, viewShown]);
  useEffect(() => () => cancelCard.current?.(), []);

  // Browsers that cannot encode WebP (Safari) capture nothing.
  useEffect(() => {
    if (mode !== 'edit') return;
    let cancelled = false;
    void canEncodeWebp().then((supported) => {
      if (!supported || cancelled) return;
      const capture = createThumbnailCapture({
        allowed: () => captureAllowed.current(),
        draw: async () => {
          const [rendered, headers] = await Promise.all([
            render('thumbnail'),
            authHeaders(),
          ]);
          const bytes = rendered.pages[0]?.bytes;
          if (bytes) return { bytes, headers };
          // A DOCX always has a page: none means its edit's layout had not
          // landed, which must not end the cycle as an XLSX's other sheet does.
          return format === 'docx' ? NOT_DRAWN_YET : null;
        },
        upload: (drawn, keepalive) =>
          uploadThumbnail({ fileId: file.id }, drawn, keepalive),
      });
      captureRef.current = capture;
      if (heldRef.current)
        openedOn(capture, heldRef.current, staleSeen.current);
    });
    const leave = () => captureRef.current?.leave();
    const hidden = () => {
      if (document.visibilityState === 'hidden') leave();
    };
    window.addEventListener('pagehide', leave);
    document.addEventListener('visibilitychange', hidden);
    return () => {
      cancelled = true;
      window.removeEventListener('pagehide', leave);
      document.removeEventListener('visibilitychange', hidden);
      // Leaving the file in the app (View, another file, another page)
      // uploads what was drawn, as the page hiding does.
      leave();
      captureRef.current?.dispose();
      captureRef.current = null;
    };
  }, [file.id, format, mode, render]);

  /** A menu item or header action: Capy's own commands run here. */
  const runMenuCommand = useCallback(
    (id: string, value?: string) => {
      const needs = officeCommandNeeds(menusRef.current, id);
      if (needs.popup === 'presenter') return openPresenter(id);
      // Capy takes the show's full screen from this click; a refusal leaves
      // the show windowed over the page.
      if (needs.fullscreen) enterFullscreen(stageRef.current);
      const command = officeHostCommand(id);
      if (command === 'film') {
        setFilmPicker(true);
        return;
      }
      const run = async () => {
        if (command === 'save') {
          // Disabled in the paused menus; a stale click does nothing.
          if (editable) await checkpoint();
        } else if (command === 'download') await downloadDraft();
        else if (command === 'print') {
          const { pages, truncated } = await render('print');
          await printPages(pages);
          if (truncated)
            userToast({
              title: m.files_office_print_truncated({
                count: String(pages.length),
              }),
              variant: 'warning',
            });
        } else if (command === 'png') {
          const [image] = (await render('png')).pages;
          if (image)
            saveBlob(
              new Blob([image.bytes], { type: 'image/png' }),
              `${file.name.slice(0, -(fileExt(file.name).length + 1)) || file.name}.png`
            );
        } else
          post({
            id,
            type: 'menu-command',
            value,
            version: OFFICE_PROTOCOL_VERSION,
          });
      };
      void run().catch((value: unknown) => {
        // A failed print leaves the document as it was: a toast, no banner.
        if (command === 'print' || command === 'png')
          userToast({
            title:
              command === 'print'
                ? m.files_office_print_failed()
                : m.files_office_png_failed(),
            variant: 'error',
          });
        // A failed save the session already shows (its banner or strip).
        else if (!sessionReported(value))
          setError(errorCopy(value, m.error_generic_body()));
      });
    },
    [
      checkpoint,
      config.origin,
      downloadDraft,
      editable,
      file.name,
      openPresenter,
      post,
      render,
    ]
  );

  /** Draws the strip under the frame's ribbon (null: none). */
  const showFrameBanner = useCallback(
    (
      banner: OfficeBanner | null,
      onAction: ((action: number | 'close') => void) | null
    ) => {
      bannerActionRef.current = onAction;
      // FileBanner reports on every render; the frame hears of a change.
      const text = JSON.stringify(banner);
      if (text === bannerSent.current) return;
      bannerSent.current = text;
      post({ banner, type: 'set-banner', version: OFFICE_PROTOCOL_VERSION });
    },
    [post]
  );

  const setRuntimeMode = useCallback(
    async (next: OfficeMode) => {
      if (next === mode) return true;
      if (next === 'edit' && !canEdit) return false;
      if (next === 'view') {
        setLeaving(true);
        try {
          await checkpoint();
          setViewBytes(await request('export'));
        } catch (value) {
          if (!sessionReported(value))
            setError(errorCopy(value, m.source_edit_save_failed()));
          setLeaving(false);
          return false;
        }
        setLeaving(false);
      } else setJoined(true);
      initializedFrame.current = -1;
      setFrameLoaded(false);
      setFrameGeneration((value) => value + 1);
      setPresenting(false);
      // The new frame reports its own: an edit frame's ready also sets one.
      setAnalysis(null);
      setMode(next);
      return true;
    },
    [canEdit, mode, checkpoint, request, setMode]
  );

  useEffect(() => () => reportInset?.(0), [reportInset]);

  // A newer epoch while this session was saved (a base handoff, a discard's
  // epoch reset) swaps to a new view instead of a reload banner; only the
  // maintenance pause keeps this view under its banner.
  const swapping = source.replaced && !source.paused;
  const ready = mode === 'view' ? !!analysis : replicaReady;
  // A swap takes the screen once the next frame has painted its document.
  const painted = ready && !!analysis;
  // Any answer settles it, the server's included (refused, unavailable,
  // outdated, an error, recovery); nothing arriving waits as a first join
  // does, until its own timeout errors (Epo 2026-10-23).
  const settled =
    painted ||
    source.status === 'error' ||
    !!(error ?? source.error) ||
    !!source.unavailable ||
    outdated ||
    source.status === 'recovery';
  useEffect(() => {
    if (swapping) swapRef.current?.onReplaced();
  }, [swapping]);
  useEffect(() => {
    if (settled) swapRef.current?.onSettled();
  }, [settled]);
  // Any settled open, a failed read or an unavailable viewer included, lets
  // the shell's speculative Canvas downloads go (Epo 2026-12-17).
  useEffect(() => {
    if (settled) finishOfficeEntry(file.id);
  }, [settled, file.id]);
  useEffect(() => {
    const requests = positionRequests.current;
    const ask = (position?: OfficePosition) =>
      new Promise<OfficePosition | null>((resolve) => {
        const id = crypto.randomUUID();
        const done = (answer: OfficePosition | null) => {
          clearTimeout(timer);
          requests.delete(id);
          resolve(answer);
        };
        const timer = setTimeout(() => done(null), POSITION_WAIT_MS);
        requests.set(id, done);
        post(
          position
            ? {
                id,
                position,
                type: 'set-position',
                version: OFFICE_PROTOCOL_VERSION,
              }
            : { id, type: 'position-request', version: OFFICE_PROTOCOL_VERSION }
        );
      });
    swapRef.current?.onPosition({ read: () => ask(), show: ask });
    return () => swapRef.current?.onPosition(null);
  }, [post]);

  // The show's full screen is Capy's: the frame hears whether it holds it,
  // and ends the show when it is left.
  useEffect(() => {
    const change = () =>
      post({
        // a slide film's own full screen, inside the stage, keeps the show on
        active: holdsFullscreen(stageRef.current),
        type: 'fullscreen',
        version: OFFICE_PROTOCOL_VERSION,
      });
    document.addEventListener('fullscreenchange', change);
    return () => document.removeEventListener('fullscreenchange', change);
  }, [post]);

  const insertFilmPicture = useCallback(
    (bytes: ArrayBuffer, name: string, link: string) =>
      post(
        {
          bytes,
          link,
          mime: 'image/jpeg',
          name,
          type: 'insert-picture',
          version: OFFICE_PROTOCOL_VERSION,
        },
        [bytes]
      ),
    [post]
  );

  // Each frame's URL names the format and the mode it opened in, fixed for
  // its lifetime: a changed src reloads the frame, and the pause's drop to
  // View keeps the frame opened for Edit.
  const frameUrl = useRef({ generation: -1, url: '' });
  if (frameUrl.current.generation !== frameGeneration)
    frameUrl.current = {
      generation: frameGeneration,
      url: runtimeFrameUrl(config.url, format, mode),
    };

  useEffect(
    () => () => {
      for (const waiters of [frameRequests, renderRequests]) {
        for (const waiter of waiters.current.values())
          waiter.reject(new Error(m.source_edit_save_failed()));
        waiters.current.clear();
      }
    },
    []
  );

  return {
    analysis,
    banner: source.banner,
    crashed: crashedFrame === frameGeneration,
    discardDraft: source.discardDraft,
    discarding: source.discarding,
    downloadDraft,
    error: error ?? source.error,
    errorId: error ? errorId : null,
    filmPicker,
    handoff: source.handoff,
    iframeAllow: config.allow,
    iframeKey: `${file.id}:${frameGeneration}`,
    iframeRef,
    iframeSandbox: config.sandbox,
    iframeUrl: frameUrl.current.url,
    insertFilmPicture,
    menus,
    mode,
    paused: source.paused,
    pausedAtOpen,
    presenting,
    readOnly: source.readOnly,
    ready,
    render,
    reopenEditor,
    replaced: source.replaced,
    retryHeld: source.retryHeld,
    retryingHeld: source.retryingHeld,
    retryView,
    runMenuCommand,
    saving: leaving || source.status === 'saving',
    setFilmPicker,
    setFrameLoaded,
    setRuntimeMode,
    setSlideFilm,
    showFrameBanner,
    sizeLimited,
    slideFilm,
    slowed: mode === 'edit' && source.slowed,
    stageRef,
    // The header says Reconnecting until the new view takes over.
    // Building: Reconnecting until it takes the screen, as the swap's header
    // reads (Epo 2026-10-22); offline and an error show as a first join's.
    status:
      swap?.building && source.status !== 'offline' && source.status !== 'error'
        ? ('reconnecting' as const)
        : source.status,
    storageFull: source.session?.storageFull,
    unavailable: outdated ? ('outdated' as const) : source.unavailable,
  };
}

/** The stage, or a slide film inside it, holds full screen. */
function holdsFullscreen(stage: HTMLElement | null) {
  const element = document.fullscreenElement;
  return !!(stage && element && stage.contains(element));
}

/** A box from the frame, cut to the frame's own; null when nothing is left. */
function clampRect(rect: OfficeRect, frame: HTMLElement): OfficeRect | null {
  const x = Math.max(0, rect.x);
  const y = Math.max(0, rect.y);
  const width = Math.min(frame.clientWidth, rect.x + rect.width) - x;
  const height = Math.min(frame.clientHeight, rect.y + rect.height) - y;
  return width > 0 && height > 0 ? { height, width, x, y } : null;
}

/** Full screen for the stage, unless it (or anything) already has it. */
function enterFullscreen(stage: HTMLElement | null) {
  if (!stage || document.fullscreenElement) return;
  stage.requestFullscreen?.().catch(() => undefined);
}

interface Rendered {
  pages: OfficeRenderedPage[];
  truncated: boolean;
}

function saveBlob(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = name;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** Each notice's toast: a new notice needs its entry here. */
const OFFICE_NOTICE_TOASTS: Record<
  OfficeNotice,
  { once: boolean; title: (imageMaxBytes: number) => string }
> = {
  // Each copy or cut is its own keystroke: every time.
  'copy-failed': { once: false, title: () => m.files_office_copy_failed() },
  'copy-too-large': {
    once: false,
    title: () => m.files_office_copy_too_large(),
  },
  // Each refused edit is its own keystroke: every time.
  'edit-too-large': {
    once: false,
    title: () => m.files_office_edit_too_large(),
  },
  // A refused keystroke repeats on every key: once per frame.
  'equation-text': { once: true, title: () => m.files_office_equation_text() },
  // The runtime sends it once until the browser is back online.
  'font-slice-unavailable': {
    once: false,
    title: () => m.files_office_font_slice_unavailable(),
  },
  // Each refused image is its own pick: every time.
  'image-budget': { once: false, title: () => m.files_office_image_budget() },
  // Each refused image is its own pick: every time.
  'image-too-large': {
    once: false,
    title: (imageMaxBytes) =>
      m.image_too_large({ limit: imageLimit(imageMaxBytes) }),
  },
  'image-type': { once: false, title: () => m.image_unreadable() },
};

/**
 * Hands an editor's engine what it did not write. A DOCX or PPTX engine takes
 * the room's updates as they arrived: this document's update event comes after
 * its collection, and the engine's Undo keeps what lands in what it deleted
 * (Q549). XLSX has no such step.
 */
export function deliverToEngine(
  doc: Y.Doc,
  format: string,
  frames: RoomFrames,
  deliver: (update: Uint8Array) => void
) {
  const asArrived = format !== 'xlsx';
  const send = (update: Uint8Array, origin: unknown) => {
    if (origin === SOURCE_IFRAME_ORIGIN) return;
    if (asArrived && origin instanceof RoomProvider) return;
    deliver(update);
  };
  doc.on('update', send);
  const stopFrames = asArrived ? frames.subscribe(deliver) : undefined;
  return () => {
    doc.off('update', send);
    stopFrames?.();
  };
}

/**
 * A frame request's limit (30 s), for a frame that never answers; it starts
 * over while the tab holds back its messages, since the XLSX runtime saves
 * only once the hold ends (Q688). Returns what clears it.
 */
export function frameRequestLimit(expire: () => void) {
  let timer: ReturnType<typeof setTimeout>;
  const arm = () => {
    timer = setTimeout(() => (isHeld() ? arm() : expire()), 30_000);
  };
  arm();
  return () => clearTimeout(timer);
}

/**
 * A render's limit (60 s), for a frame that never answers. A view asked
 * before every page is in prints once they are, so `waiting` (started at
 * `ready`) holds the minute until then (Q804 A). Returns what clears it.
 */
export function renderLimit(
  expire: () => void,
  waiting: Set<() => void> | null
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const start = () => {
    timer = setTimeout(expire, 60_000);
  };
  if (waiting) waiting.add(start);
  else start();
  return () => {
    waiting?.delete(start);
    clearTimeout(timer);
  };
}

/**
 * A frame's zoom: kept for this view's next frame and, from the view on
 * screen, for the next view a room swap opens, as the 2026-10-06 zoom line
 * keeps it while the file stays open; a view building hidden hasn't been
 * seen.
 */
export function keepZoom(
  zoom: OfficeZoom,
  kept: { current: OfficeZoom | undefined },
  swap: Pick<OfficeSwap, 'building' | 'zoom'> | undefined
) {
  kept.current = zoom;
  if (swap && !swap.building) swap.zoom.current = zoom;
}

/**
 * The `set-capabilities` canEdit: an editable frame showing the room's
 * current document. While the tab holds back its collaboration messages
 * (pacing, pieces, a timeout; Epo 2026-10-18) a DOCX or PPTX editor pauses,
 * as for any pause; the XLSX editor takes `sending` instead and refuses edits
 * with a busy cursor.
 */
export function frameCanEdit({
  current,
  editable,
  format,
  sending,
}: {
  current: boolean;
  editable: boolean;
  format: OfficeFormat;
  sending: boolean;
}) {
  return editable && current && !(sending && format !== 'xlsx');
}

/**
 * The notices a frame shows, each as its entry says: a `once` notice once per
 * frame (a new frame starts over), the others every time. `imageMaxBytes` is
 * the edit session's image cap, which the size notice names.
 */
export function officeNotices(toast: (title: string) => void) {
  const shown = new Set<OfficeNotice>();
  return {
    frame: () => shown.clear(),
    show: (notice: OfficeNotice, imageMaxBytes: number) => {
      const { once, title } = OFFICE_NOTICE_TOASTS[notice];
      if (once && shown.has(notice)) return;
      shown.add(notice);
      toast(title(imageMaxBytes));
    },
  };
}

/**
 * The frame's `open-presenter`: opens the presenter window only for a command
 * Capy itself opens it for (`popup: 'presenter'` in the frame's menus), so the
 * sandboxed runtime cannot have Capy open a window for anything else.
 */
export function openRequestedPresenter(
  menus: Parameters<typeof officeCommandNeeds>[0],
  id: string,
  open: (id: string) => void
) {
  if (officeCommandNeeds(menus, id).popup === 'presenter') open(id);
}

/**
 * Capy focus a newly opened DOCX leaves alone: anything in an open dialog,
 * alert dialog or menu, or a field taking typing, also behind a shadow root
 * (MathLive's math-field).
 */
export function keepsFocus(element: Element | null): boolean {
  if (!element) return false;
  if (element.closest('[role=dialog],[role=alertdialog],[role=menu]'))
    return true;
  let focused = element;
  while (focused.shadowRoot?.activeElement)
    focused = focused.shadowRoot.activeElement;
  return (
    ['INPUT', 'TEXTAREA', 'SELECT'].includes(focused.tagName) ||
    (focused as HTMLElement).isContentEditable === true
  );
}
