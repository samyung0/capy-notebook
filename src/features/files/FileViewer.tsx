import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import {
  lazy,
  type ReactNode,
  Suspense,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  fileLinksQuery,
  useFileLinks,
  useMe,
  useRetryFileProcessing,
  useRetryingFileIds,
  useWorkspace,
} from '@/api/hooks';
import type {
  Region,
  SourceFile,
  StorageFullBy,
  ViewableFile,
} from '@/api/types';
import { AppErrorBoundary } from '@/components/app/AppErrorBoundary';
import { Button } from '@/components/ui/Button';
import { OfficeInsetContext } from '@/components/ui/floatingBarContext';
import { Icon } from '@/components/ui/Icon';
import { dismissToast, userToast } from '@/components/ui/userToast';
import {
  filmCard,
  imageCard,
  pdfCard,
  useCardCapture,
} from '@/features/files/cardDrawing';
import { ImageViewer } from '@/features/files/ImageViewer';
import { onPhone, tabHidden } from '@/features/notes/roomSwap';
import { retryStartedToast } from '@/features/workspace/retryProcessing';
import { useAccountFrozen } from '@/features/workspace/WorkspaceHealth';
import { m } from '@/i18n';
import { cn } from '@/lib/cn';
import { unexpectedErrorId } from '@/lib/errors';
import { useLoadedChunk } from '@/lib/useLoadedChunk';
import { audioStartMs } from './citationRegions';
import {
  FileEmpty,
  FileError,
  FileLoading,
  StorageFullBanner,
} from './FileStates';
import {
  EditorStatusContext,
  FileActionsTarget,
  FileHeaderTarget,
  FileMenuShown,
  FileMenuTarget,
  PresenceContext,
} from './fileModeContext';
import {
  canConvertLegacy,
  fileExt,
  fileIsIngesting,
  IMAGE_MIN_ZOOM,
  isImageFile,
  legacyOfficeTarget,
  officeFormatOf,
  SHEET_EXTS,
  TEXT_EXTS,
} from './fileUtils';
import type {
  OfficeCitation,
  OfficeFormat,
  OfficeZoom,
} from './officeProtocol';
import { officeSwapPlaces } from './officeSwapPlaces';
import { officeViewChunks } from './officeViewChunks';
import { SourceTextView } from './SourceTextView';
import { holdSource, readSourceLinks } from './sourceOpen';
import { officeRuntimeKey } from './useOfficeRuntime';
import { pdfAnnotationsQuery } from './usePdfMarks';

const PdfView = lazy(() => import('./PdfView'));
const CsvView = lazy(() => import('./CsvView'));
const TextView = lazy(() => import('./TextView'));
const FilmFileView = lazy(() => import('@/features/films/FilmFileView'));

const AUDIO_EXTS = new Set([
  'mp3',
  'wav',
  'm4a',
  'ogg',
  'flac',
  'aac',
  'webm',
  'mp4',
  'mpeg',
  'mpga',
  'opus',
]);
function lazyView(node: ReactNode) {
  return <Suspense fallback={<FileLoading />}>{node}</Suspense>;
}

/**
 * The format's view once its module is in (the route starts the import with
 * the file's row), rendered without suspending: a lazy view suspends on its
 * first render even when its chunk is in, and React then holds the reveal
 * until 300 ms after the fallback showed, so the frame started that much
 * later. A failed import throws here, for the error boundary.
 */
function useOfficeView(format: OfficeFormat) {
  return useLoadedChunk(officeViewChunks[format])?.default ?? null;
}

/** Seeking past the buffered range re-reads the URL, which may have expired by
 * then; the retry fetches a fresh pair and the new URL remounts this view. A
 * cited transcript passage moves the player to its first sentence. */
export function AudioView({
  file,
  onRetry,
  regions,
}: {
  file: ViewableFile;
  onRetry: () => void;
  regions?: Region[];
}) {
  const [failed, setFailed] = useState(false);
  const player = useRef<HTMLAudioElement>(null);
  // Each citation click passes a fresh regions array, so a second click on
  // the same passage seeks again.
  useEffect(() => {
    const start = audioStartMs(regions);
    if (player.current && start !== undefined) {
      player.current.currentTime = start / 1000;
    }
  }, [regions]);
  if (failed) return <FileError onRetry={onRetry} />;
  return (
    <div className="grid h-full place-items-center">
      <div className="flex w-full max-w-140 flex-col items-center gap-3">
        <p className="t-subtitle">{file.name}</p>
        <audio
          className="w-full"
          controls
          onError={() => setFailed(true)}
          ref={player}
          src={file.url}
        />
      </div>
    </div>
  );
}

/** The download-only screen of a file nothing here opens. With `convertTo`
 * (an old Office file that is not converted, opened by someone who may
 * reprocess it; mock A, Epo 2026-11-11) it offers the conversion: the file's
 * Retry processing, with its toast. */
/** A file the app cannot show: what it is, and its download. `download`
 * replaces the workspace file's link (a hand-in's, on the Grading tab). */
export function UnsupportedPreview({
  convertTo,
  download: ownDownload,
  file,
}: {
  convertTo?: OfficeFormat;
  download?: () => void;
  file: Pick<SourceFile, 'id' | 'name' | 'workspaceId'>;
}) {
  const ext = fileExt(file.name);
  const queryClient = useQueryClient();
  const workspaceId = file.workspaceId || null;
  const { mutateAsync: retryProcessing } = useRetryFileProcessing(workspaceId);
  // Off until the reread file shows as converting, like the ⋮ Retry.
  const retrying = useRetryingFileIds(workspaceId).includes(file.id);
  // The link is signed when clicked, not when the view opened: open the tab
  // first so the navigation stays inside the click's popup allowance.
  const download = () => {
    const tab = window.open('', '_blank');
    if (tab) tab.opener = null;
    queryClient.fetchQuery(fileLinksQuery(file.id)).then(
      (links) => {
        if (tab) tab.location.href = links.url;
      },
      () => tab?.close()
    );
  };
  const downloadButton = (
    <Button
      iconLeft="download"
      iconLeftClassName="me-1"
      onClick={ownDownload ?? download}
      variant="ghost-hover"
    >
      {m.files_download_original({ name: file.name })}
    </Button>
  );
  return (
    <div className="grid h-full place-items-center px-4">
      <div className="flex max-w-sm flex-col items-center gap-2 text-center">
        <Icon className="non-scaling-svg size-8" name="files" />
        <p className="t-subtitle">
          {convertTo ? m.files_legacy_title() : m.files_preview_unavailable()}
        </p>
        <p className="t-meta text-fg-muted">
          {convertTo
            ? m.files_legacy_body({ ext: `.${ext}`, target: `.${convertTo}` })
            : ext
              ? m.files_preview_unsupported_body({ ext: `.${ext}` })
              : m.files_preview_unsupported_body_noext()}
        </p>
        {convertTo ? (
          <div className="mt-1.5 flex max-w-full flex-col items-center gap-0.5">
            <Button
              disabled={retrying}
              // The server reruns the file's own upload (the conversion,
              // then its stored parse mode); 'fast' only names the route.
              onClick={() =>
                void retryProcessing({ id: file.id, parseMode: 'fast' }).then(
                  retryStartedToast,
                  () => {}
                )
              }
            >
              {m.files_legacy_convert()}
            </Button>
            {downloadButton}
          </div>
        ) : (
          downloadButton
        )}
      </div>
    </div>
  );
}

interface FileViewerProps {
  citation?: OfficeCitation & {
    /** A cut quote's last characters. */
    quoteEnd?: string;
  };
  file: SourceFile | null;
  imageZoom?: number;
  onImageZoomChange?: (next: number) => void;
  /** 1-based page to scroll to in a paginated citation preview. */
  page?: number;
  /** The parser's boxes around the cited text in a PDF. */
  regions?: Region[];
}

export function FileViewer(props: FileViewerProps) {
  return (
    <AppErrorBoundary resetKeys={[props.file?.id]}>
      <FileViewerContent {...props} />
    </AppErrorBoundary>
  );
}

function FileViewerContent({
  file,
  imageZoom = IMAGE_MIN_ZOOM,
  onImageZoomChange,
  page,
  regions,
  citation,
}: FileViewerProps) {
  const { data: workspace, isPending: workspacePending } = useWorkspace(
    file?.workspaceId ?? '',
    { errorBoundary: false }
  );
  const frozen = useAccountFrozen();
  const { data: me, isPending: mePending } = useMe({ errorBoundary: false });
  // An Office file's view reads its link through the open its route started
  // (sourceOpen.ts), not here.
  const office = file?.hasBytes ? officeFormatOf(file) : null;
  // The row only says bytes exist; B2 needs a presigned link the
  // bearer-authenticated API hands out per file. The first read takes the one
  // the route started beside the row.
  const linkFileId = file?.hasBytes && !office ? file.id : '';
  const {
    data: links,
    error: linksError,
    isPending: linksPending,
    isError: linksFailed,
    refetch: refetchLinks,
  } = useFileLinks(linkFileId, { errorBoundary: false }, () =>
    readSourceLinks(linkFileId)
  );
  // While this view shows the file the route reads no link for it (its loader
  // runs again on every search change).
  useEffect(
    () => (linkFileId ? holdSource(linkFileId) : undefined),
    [linkFileId]
  );
  // Private marks need only the file id. Reading them here runs alongside the
  // link fetch instead of after the whole PDF downloads; the overlay draws them
  // once the pages exist, so the document never waits on this.
  const isPdf =
    !!file?.hasBytes && (file.kind === 'pdf' || fileExt(file.name) === 'pdf');
  // Opened from the Trash: no edits until restored; its reader's own marks
  // show read-only (Epo 2026-11-12).
  const trashed = !!file?.trash;
  const {
    errorUpdatedAt: annotationsErrorUpdatedAt,
    isError: annotationsFailed,
  } = useQuery({
    ...pdfAnnotationsQuery(file?.id ?? ''),
    enabled: isPdf,
  });
  useEffect(() => {
    if (!isPdf || !annotationsFailed || !annotationsErrorUpdatedAt) return;
    const id = userToast({
      id: `pdf-annotations:${file?.id}`,
      title: m.pdf_annotations_failed(),
      variant: 'error',
    });
    return () => {
      dismissToast(id);
    };
  }, [annotationsErrorUpdatedAt, annotationsFailed, file?.id, isPdf]);
  if (!file) {
    // TODO: shouldnt this throw errors?
    return (
      <div className="grid h-full place-items-center">
        <div className="flex flex-col items-center gap-2">
          <Icon className="non-scaling-svg size-8" name="files" />
          <p>{m.files_select_to_read()}</p>
        </div>
      </div>
    );
  }

  if (!file.hasBytes) return <FileEmpty />;
  // An old Office file being converted: the loader, until it is renamed and
  // opens as its new format (mock A's state 2, Epo 2026-11-11).
  if (fileIsIngesting(file.status) && legacyOfficeTarget(file.name)) {
    return <FileLoading message={m.files_converting()} />;
  }
  // A standalone file (no workspace) opens only for its owner, who edits it
  // unless their account is frozen (Epo 2026-10-27): its account state stands
  // in for a workspace's capabilities, so neither allows Edit before it loads.
  // No file opens in Edit while /me says files are view-only (Q853 A).
  const standalone = !file.workspaceId;
  const canEditMetadata =
    !trashed &&
    (standalone
      ? !(mePending || frozen)
      : !!workspace?.capabilities.canEditContent);
  const canEdit = canEditMetadata && !!me?.filesEditable;
  if (office) {
    // The capability picks View or Edit once, when the view mounts.
    if (mePending || (!standalone && workspacePending)) return <FileLoading />;
    return (
      <OfficeFileView
        canEdit={canEdit}
        citation={citation}
        file={file}
        format={office}
      />
    );
  }
  // An old Office file that is not converted offers the conversion to whoever
  // may reprocess it, which the workspace says.
  const convertTo = legacyOfficeTarget(file.name);
  if (convertTo) {
    if (!standalone && workspacePending) return <FileLoading />;
    if (!trashed && canConvertLegacy(file, workspace, frozen)) {
      return <UnsupportedPreview convertTo={convertTo} file={file} />;
    }
  }
  if (linksPending) return <FileLoading />;
  if (linksFailed || !links) {
    return (
      <FileError
        errorId={unexpectedErrorId(linksError)}
        onRetry={() => void refetchLinks()}
      />
    );
  }
  return (
    <ResolvedFileView
      annotationsReadOnly={trashed || frozen || !!links.storageFull}
      canEdit={canEdit}
      canEditMetadata={canEditMetadata}
      citation={citation}
      file={{ ...file, sha: links.sourceSHA256, url: links.url }}
      imageZoom={imageZoom}
      onImageZoomChange={onImageZoomChange}
      onRetryLinks={() => refetchLinks()}
      page={page}
      regions={regions}
      storageFull={links.storageFull}
    />
  );
}

interface OfficeFileProps {
  canEdit: boolean;
  citation?: OfficeCitation;
  file: SourceFile;
  format: OfficeFormat;
}

/** DOCX, XLSX and PPTX in the Office runtime, keyed by the file so a switch
 * leaves no session or frame of the previous one. */
function OfficeFileView(props: OfficeFileProps) {
  return lazyView(
    <OfficeSwap
      key={officeRuntimeKey(props.file, props.file.revision)}
      {...props}
    />
  );
}

/**
 * A newer epoch while the editor is saved (a base handoff, a discard's epoch
 * reset) swaps renderers instead of a reload banner (Epo 2026-10-22): the
 * paused view stays on screen while a second view, with its own frame and
 * session, opens the new epoch hidden beside it, and takes the screen once
 * it is ready. A hidden tab swaps at once, and so does a phone, which holds
 * one frame. Each view keeps its own slot: a frame moved in the DOM reloads.
 */
function OfficeSwap({ format, ...props }: OfficeFileProps) {
  // Views by generation: the one on screen and the one building beside it.
  const [views, setViews] = useState<{ next: number | null; shown: number }>({
    next: null,
    shown: 0,
  });
  const viewsRef = useRef(views);
  viewsRef.current = views;
  // Each view's frame position calls and the place an at-once swap carries.
  const [places] = useState(() =>
    officeSwapPlaces(() => viewsRef.current, setViews)
  );
  const building = views.next;
  // A tab hidden during the build swaps at once: the reader's place goes
  // with it and is shown once the next view settles (review L2).
  useEffect(() => {
    if (building === null) return;
    const hidden = () => {
      if (tabHidden()) void places.hidden(building);
    };
    document.addEventListener('visibilitychange', hidden);
    return () => document.removeEventListener('visibilitychange', hidden);
  }, [building, places]);
  const View = useOfficeView(format);
  const generations =
    building === null ? [views.shown] : [views.shown, building];
  // The tab goes with the swap; a tab picked while the next view builds stays
  // behind (a paused view, a few seconds). The zoom goes too, and one picked
  // meanwhile follows with the reader's place.
  const ribbonTab = useRef<string | null>(null);
  const zoom = useRef<OfficeZoom | undefined>(undefined);
  if (!View) return <FileLoading />;
  return (
    <div className="relative h-full">
      {generations.map((generation) => {
        const role =
          generation === building
            ? 'next'
            : building === null
              ? 'live'
              : 'replaced';
        return (
          <OfficeSlot key={generation} role={role}>
            <View
              {...props}
              startEditing={generation > 0}
              swap={{
                building: role === 'next',
                onPosition: (position) => {
                  if (position) places.positions.set(generation, position);
                  else places.positions.delete(generation);
                },
                onReplaced: () =>
                  void places.replaced(generation, tabHidden() || onPhone()),
                onSettled: () => void places.settled(generation),
                ribbonTab,
                zoom,
              }}
            />
          </OfficeSlot>
        );
      })}
    </div>
  );
}

/**
 * One Office view's slot. The view building hidden takes no input and keeps
 * out of the header (status, mode control, menus); the replaced one leaves
 * the avatar group and the floating bar's inset to it, so its unmount clears
 * neither.
 */
function OfficeSlot({
  children,
  role,
}: {
  children: ReactNode;
  role: 'live' | 'next' | 'replaced';
}) {
  const next = role === 'next';
  const leaving = role === 'replaced';
  // The header's file status is the building view's (Reconnecting, a slowed
  // open's line, Offline), as a first join's would be (Epo 2026-10-23); the
  // replaced view reports nothing more.
  const status = useContext(EditorStatusContext);
  const presence = useContext(PresenceContext);
  const inset = useContext(OfficeInsetContext);
  const header = useContext(FileHeaderTarget);
  const menu = useContext(FileMenuTarget);
  const actions = useContext(FileActionsTarget);
  const menuShown = useContext(FileMenuShown);
  return (
    <div
      aria-hidden={next || undefined}
      className={cn('h-full', next && 'invisible absolute inset-0')}
      data-office-view={role}
      inert={next}
    >
      <EditorStatusContext.Provider value={leaving ? null : status}>
        <PresenceContext.Provider value={leaving ? null : presence}>
          <OfficeInsetContext.Provider value={leaving ? null : inset}>
            <FileHeaderTarget.Provider value={next ? null : header}>
              <FileMenuTarget.Provider value={next ? null : menu}>
                <FileActionsTarget.Provider value={next ? null : actions}>
                  <FileMenuShown.Provider value={next ? null : menuShown}>
                    {children}
                  </FileMenuShown.Provider>
                </FileActionsTarget.Provider>
              </FileMenuTarget.Provider>
            </FileHeaderTarget.Provider>
          </OfficeInsetContext.Provider>
        </PresenceContext.Provider>
      </EditorStatusContext.Provider>
    </div>
  );
}

function ResolvedFileView({
  annotationsReadOnly,
  canEdit,
  canEditMetadata,
  citation,
  file,
  imageZoom,
  onImageZoomChange,
  onRetryLinks,
  page,
  regions,
  storageFull,
}: Omit<FileViewerProps, 'file' | 'imageZoom'> & {
  /** PDF marks are open to every reader but not to a frozen account or while
   * the file's payer is at its storage limit. */
  annotationsReadOnly: boolean;
  /** Content controls follow the workspace capabilities, which the reader's
   * frozen account turns off. */
  canEdit: boolean;
  canEditMetadata: boolean;
  file: ViewableFile;
  imageZoom: number;
  onRetryLinks: () => Promise<unknown>;
  /** The file's payer (its uploader) is at its storage limit. */
  storageFull?: StorageFullBy;
}) {
  const [previewAttempt, setPreviewAttempt] = useState(0);
  // The card's drawing when Go says it is needed: page 1, the image, the
  // film's first frame (cardDrawing.ts).
  const [pdfDocument, setPdfDocument] = useState<PDFDocumentProxy | null>(null);
  const filmRoot = useRef<HTMLDivElement>(null);
  const isPdf = file.kind === 'pdf' || fileExt(file.name) === 'pdf';
  let drawCard: (() => Promise<ArrayBuffer | null>) | null = null;
  if (isPdf) drawCard = pdfDocument && (() => pdfCard(pdfDocument));
  else if (isImageFile(file)) drawCard = () => imageCard(file.url);
  else if (file.kind === 'film')
    drawCard = () => filmCard(() => filmRoot.current);
  useCardCapture(file, drawCard);
  const cited = useMemo(
    () => citation && { end: citation.quoteEnd, start: citation.quote },
    [citation]
  );
  const retryPreview = async () => {
    await onRetryLinks();
    // Restart even when the signer returns the same URL. Keep source editors mounted.
    setPreviewAttempt((attempt) => attempt + 1);
  };
  const ext = fileExt(file.name);

  if (isPdf) {
    const pdf = lazyView(
      <PdfView
        annotationFile={file}
        annotationsReadOnly={annotationsReadOnly}
        cited={cited}
        onDocument={setPdfDocument}
        onRetry={onRetryLinks}
        page={page}
        regions={regions}
        url={file.url}
      />
    );
    if (!storageFull) return pdf;
    return (
      <div className="flex h-full min-h-0 flex-col">
        <StorageFullBanner by={storageFull} />
        <div className="min-h-0 flex-1">{pdf}</div>
      </div>
    );
  }

  if (isImageFile(file)) {
    return (
      <ImageViewer
        alt={file.name}
        key={`${file.url}:${previewAttempt}`}
        onRetry={retryPreview}
        onZoomChange={onImageZoomChange}
        url={file.url}
        zoom={imageZoom}
      />
    );
  }

  if (file.kind === 'film')
    return lazyView(
      <div className="contents" ref={filmRoot}>
        <FilmFileView
          canEdit={canEditMetadata}
          file={file}
          key={`${file.id}:${file.url}:${previewAttempt}`}
          onRetry={retryPreview}
        />
      </div>
    );

  if (file.kind === 'audio' || AUDIO_EXTS.has(ext)) {
    return (
      <AudioView
        file={file}
        key={`${file.url}:${previewAttempt}`}
        onRetry={retryPreview}
        regions={regions}
      />
    );
  }

  if (file.kind === 'sheet' || SHEET_EXTS.has(ext)) {
    if (ext === 'csv' || ext === 'tsv')
      return lazyView(
        <SourceTextView
          canEdit={canEdit}
          file={file}
          key={file.id}
          renderPreview={(url) => (
            <CsvView
              key={`${url ?? file.url}:${previewAttempt}`}
              onRetry={retryPreview}
              url={url ?? file.url}
            />
          )}
        />
      );
    // XLSX opens in OfficeFileView.
    return <UnsupportedPreview file={file} />;
  }

  // PPTX opens in OfficeFileView. A legacy .ppt (or .doc, .xls) is renamed
  // once converted and opens there too; until then, or when its conversion
  // failed, it stays downloadable.
  if (file.kind === 'slides') return <UnsupportedPreview file={file} />;

  const isMarkdown = file.kind === 'md' || ext === 'md' || ext === 'markdown';
  const isText =
    isMarkdown ||
    file.kind === 'txt' ||
    file.kind === 'json' ||
    TEXT_EXTS.has(ext);
  if (isText) {
    return lazyView(
      <SourceTextView
        canEdit={canEdit}
        file={file}
        key={file.id}
        renderPreview={(url) => (
          <TextView
            key={previewAttempt}
            markdown={isMarkdown}
            onRetry={retryPreview}
            url={url ?? file.url}
          />
        )}
      />
    );
  }

  return <UnsupportedPreview file={file} />;
}
