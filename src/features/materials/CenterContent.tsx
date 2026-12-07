import {
  type ComponentProps,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { deletedItemOf, qk } from '@/api/client';
import { useFile, useMe, useRecordOpen } from '@/api/hooks';
import type {
  Region,
  SourceFile,
  Topic,
  Trashed,
  UserColor,
} from '@/api/types';
import { BannerStack, FileBanner } from '@/components/banners/FileBanner';
import { DeletedDownload } from '@/components/banners/SaveBanner';
import { Icon } from '@/components/ui/Icon';
import type { MenuItem } from '@/components/ui/Menu';
import { ProgressBar } from '@/components/ui/ProgressBar';
import {
  isAccessRefused,
  isRefusedRead,
  useAccessLostNotice,
} from '@/features/collaboration/accessLostNotice';
import { downloadShownEdits } from '@/features/collaboration/deletedEditsToast';
import {
  deletedTarget,
  useDeletedEdits,
} from '@/features/collaboration/lostEdits';
import { createPresenceStore } from '@/features/collaboration/presence';
import {
  FileError,
  FileLoading,
  FileNotIndexedBanner,
  UnavailableItem,
} from '@/features/files/FileStates';
import { FileViewer } from '@/features/files/FileViewer';
import {
  EditorStatusContext,
  FileActionsTarget,
  FileHeaderTarget,
  FileMenuShown,
  FileMenuTarget,
  FileModeContext,
  PhoneMenuItems,
  PresenceContext,
} from '@/features/files/fileModeContext';
import {
  fileIsIngesting,
  IMAGE_MIN_ZOOM,
  legacyOfficeTarget,
} from '@/features/files/fileUtils';
import type { OfficeCitation } from '@/features/files/officeProtocol';
import { TrashBanner } from '@/features/files/TrashBanner';
import type { ExportFormat } from '@/features/notes/export/render';
import { m } from '@/i18n';
import { cn } from '@/lib/cn';
import { unexpectedErrorId } from '@/lib/errors';
import { useFullscreenSearch } from '@/lib/useFullscreenSearch';
import { useLoadedChunk } from '@/lib/useLoadedChunk';
import {
  createEditorStatusStore,
  EditorStatusStoreContext,
  Header,
  type OneColumnChrome,
} from './CenterContentHeader';
import { EmptyCenter } from './EmptyCenter';
import { materialBodyChunk } from './loadCenterContent';
import type { MaterialBody } from './MaterialBody';
import { MaterialLoading } from './MaterialLoading';
import type { MaterialMode } from './modePolicy';
import { type OpenItem, readDocumentMode, saveDocumentMode } from './openItem';
import {
  type ShownDeleted,
  ShownDeletedContext,
  useShowDeleted,
} from './shownDeleted';

/** The center pane. Dispatches on the currently-open item — a source file or a
 * study material — and renders a consistent header plus the item body. Quiz and
 * flashcards materials get view actions in the header; mindmaps/diagrams render inline.
 * User-authored notes take over the whole pane with the editable Plate editor. */
export function CenterContent({
  topics,
  item,
  readOnly = false,
  color,
  onDeleted,
  onModeChange,
  page,
  requestedMode = null,
  workspaceId,
  leading,
  oneColumn,
  standalone = false,
  trash,
}: {
  /** The page shown under the header while no file is open: the
   * workspace's Dashboard or a Study page (one column; from lg the
   * workspace draws it without the header). */
  page?: ReactNode;
  /** Below lg: the title opens Files and ⋮ carries the workspace actions. */
  oneColumn?: OneColumnChrome;
  standalone?: boolean;
  /** Workspace chrome drawn before the file name in the header. */
  leading?: ReactNode;
  topics: Topic[];
  item: OpenItem | null;
  readOnly?: boolean;
  /** Opened from the Trash: read-only, joining no room, until restored. */
  trash?: Trashed;
  color?: UserColor;
  onDeleted: () => void;
  requestedMode?: MaterialMode | null;
  onModeChange: (mode: MaterialMode) => void;
  workspaceId: string;
}) {
  const [fileHeader, setFileHeader] = useState<HTMLSpanElement | null>(null);
  const [fileMenu, setFileMenu] = useState<HTMLSpanElement | null>(null);
  const [fileActions, setFileActions] = useState<HTMLSpanElement | null>(null);
  // What the open file puts in ⋮ on phones (usePhoneMenuItem).
  const [phoneItems, setPhoneItems] = useState<Record<string, MenuItem>>({});
  const setPhoneItem = useCallback(
    (key: string, menuItem: MenuItem | null) =>
      setPhoneItems((current) => {
        const { [key]: _gone, ...rest } = current;
        return menuItem ? { ...rest, [key]: menuItem } : rest;
      }),
    []
  );
  const [imageZoom, setImageZoom] = useState(IMAGE_MIN_ZOOM);
  // An Office or text file's: a material opens at the highest mode its reader
  // may have (Epo 2026-11-04).
  const fileMode =
    item?.kind === 'file' ? (requestedMode ?? readDocumentMode(item)) : 'view';
  // Full screen lives in the URL; opening another item drops it with the
  // rest of the search.
  const [isFullscreen, setFullscreen] = useFullscreenSearch();
  const [editorStatus] = useState(createEditorStatusStore);
  // Stable: the store's own setter, so reporting never re-renders this pane.
  const setEditorStatus = editorStatus.getState().report;
  // The open room's other editors, for the header's avatar group.
  const [presence] = useState(createPresenceStore);
  const setPresence = presence.getState().report;
  // An Office file's menus reached the header: its second row shows.
  const [menuShown, setMenuShown] = useState(false);
  // A deleted item whose unsent edits the body shows: its strip's and ⋮'s
  // Download (Epo 2026-11-20).
  const [shownDeleted, setShownDeleted] = useState<ShownDeleted | null>(null);
  const stripDownload = useMemo(
    () =>
      shownDeleted &&
      (() => void downloadShownEdits(shownDeleted.target, shownDeleted.item)),
    [shownDeleted]
  );
  const deletedDownloads = useMemo(
    () => deletedMenuItems(shownDeleted),
    [shownDeleted]
  );

  useEffect(() => {
    setImageZoom(IMAGE_MIN_ZOOM);
    setEditorStatus(null);
    setPresence(null);
    setMenuShown(false);
  }, [item?.kind, item?.id]);

  useEffect(() => {
    if (item?.kind === 'file' && requestedMode)
      saveDocumentMode(item, requestedMode);
  }, [item?.kind, item?.id, requestedMode]);

  // Each open orders Recent Files (the hook sends at most one per item per
  // few minutes); one in the trash is not recent.
  const recordOpen = useRecordOpen();
  const openKind = item?.kind;
  const openId = item?.id;
  const trashed = !!trash;
  useEffect(() => {
    if (openKind && openId && !trashed)
      recordOpen({ id: openId, kind: openKind });
  }, [openKind, openId, recordOpen, trashed]);

  const changeFileMode = (nextMode: MaterialMode) => {
    setEditorStatus(null);
    setPresence(null);
    if (item?.kind === 'file') saveDocumentMode(item, nextMode);
    onModeChange(nextMode);
  };

  if (!item) {
    return (
      <EmptyCenter
        leading={leading}
        oneColumn={oneColumn}
        page={page}
        workspaceId={standalone ? '' : workspaceId}
      />
    );
  }
  return (
    <FileModeContext.Provider
      value={{ mode: fileMode, onChange: changeFileMode }}
    >
      <FileHeaderTarget.Provider value={fileHeader}>
        <FileMenuTarget.Provider value={fileMenu}>
          <FileActionsTarget.Provider value={fileActions}>
            <EditorStatusContext.Provider value={setEditorStatus}>
              <EditorStatusStoreContext.Provider value={editorStatus}>
                <PresenceContext.Provider value={setPresence}>
                  <FileMenuShown.Provider value={setMenuShown}>
                    <PhoneMenuItems.Provider value={setPhoneItem}>
                      <div
                        className={cn(
                          // Only fullscreen needs its own fill; in the panel the
                          // panel's shows through, frosted or not. Fixed, it
                          // covers both side panels without closing them.
                          'flex min-h-0 flex-1 flex-col',
                          isFullscreen && 'fixed inset-0 z-40 bg-surface'
                        )}
                      >
                        {/* Hidden, not unmounted: the file's controls portal
                         * into the header's slots. */}
                        <div className={isFullscreen ? 'hidden' : 'contents'}>
                          <Header
                            color={color}
                            deletedDownloads={deletedDownloads}
                            editorStatus={editorStatus}
                            fileActions={
                              <span
                                className="flex items-center"
                                ref={setFileActions}
                              />
                            }
                            fileControls={
                              <span
                                className="flex items-center"
                                ref={setFileHeader}
                              />
                            }
                            imageZoom={imageZoom}
                            isFullscreen={isFullscreen}
                            item={item}
                            leading={leading}
                            menuBar={
                              <span
                                className="flex min-w-0 items-center"
                                ref={setFileMenu}
                              />
                            }
                            menuShown={menuShown}
                            onDeleted={onDeleted}
                            oneColumn={oneColumn}
                            onImageZoomChange={setImageZoom}
                            onToggleFullscreen={() =>
                              setFullscreen(!isFullscreen)
                            }
                            phoneItems={Object.values(phoneItems)}
                            presence={presence}
                            readOnly={readOnly}
                            standalone={standalone}
                            topics={topics}
                            trashed={trashed}
                            workspaceId={workspaceId}
                          />
                        </div>
                        {/* One strip at a time under the header: the newest shows. */}
                        <ShownDeletedContext.Provider value={setShownDeleted}>
                          <DeletedDownload.Provider value={stripDownload}>
                            <BannerStack key={item.id}>
                              {trash && (
                                <TrashBanner
                                  item={item}
                                  trash={trash}
                                  workspaceId={workspaceId}
                                />
                              )}
                              <div
                                className={cn(
                                  'relative min-h-0 flex-1',
                                  item.kind === 'file'
                                    ? 'flex flex-col overflow-hidden'
                                    : 'overflow-auto'
                                )}
                              >
                                {item.kind === 'material' && (
                                  <LoadedMaterialBody
                                    allowExternalAssets={!readOnly}
                                    centerQuiz={!standalone}
                                    citation={item.citation}
                                    key={item.id}
                                    materialId={item.id}
                                    onEditorStatusChange={setEditorStatus}
                                    onPresenceChange={setPresence}
                                    readOnly={readOnly}
                                    target={item.target}
                                    trashed={trashed}
                                    workspaceId={workspaceId}
                                  />
                                )}
                                {item.kind === 'file' && (
                                  <FileBody
                                    citation={item.citation}
                                    color={color}
                                    fileId={item.id}
                                    imageZoom={imageZoom}
                                    key={item.id}
                                    onImageZoomChange={setImageZoom}
                                    page={item.page}
                                    regions={item.regions}
                                    trashed={trashed}
                                  />
                                )}
                              </div>
                            </BannerStack>
                          </DeletedDownload.Provider>
                        </ShownDeletedContext.Provider>
                      </div>
                    </PhoneMenuItems.Provider>
                  </FileMenuShown.Provider>
                </PresenceContext.Provider>
              </EditorStatusStoreContext.Provider>
            </EditorStatusContext.Provider>
          </FileActionsTarget.Provider>
        </FileMenuTarget.Provider>
      </FileHeaderTarget.Provider>
    </FileModeContext.Provider>
  );
}

/** A material's body from its chunk (`materialBodyChunk`), without React
 * Suspense: the skeleton while it loads, as the body's own first paint. */
function LoadedMaterialBody(props: ComponentProps<typeof MaterialBody>) {
  const module = useLoadedChunk(materialBodyChunk);
  if (!module) return <MaterialLoading />;
  return <module.MaterialBody {...props} />;
}

/** The header ⋮'s downloads of a deleted item's unsent edits, made from what
 * the page shows, as its strip's Download (Epo 2026-11-20): a note's as
 * Markdown and Word, a file's in its own format. Other kinds have no download
 * in ⋮: their strip's, and a canvas's Download as image in its board menu. */
function deletedMenuItems(shown: ShownDeleted | null): MenuItem[] {
  if (!shown) return [];
  const save = (format?: ExportFormat) => () =>
    void downloadShownEdits(shown.target, shown.item, format);
  if (shown.target.file)
    return [{ icon: 'download', label: m.action_download(), onClick: save() }];
  if (shown.item.kind !== 'note') return [];
  return [
    {
      icon: 'download',
      label: m.action_download_markdown(),
      onClick: save('markdown'),
    },
    {
      icon: 'download',
      label: m.action_download_docx(),
      onClick: save('docx'),
    },
  ];
}

/** An open file's body: its viewer, or what its read says instead. */
export function FileBody({
  fileId,
  color,
  imageZoom,
  onImageZoomChange,
  page,
  regions,
  citation,
  trashed,
}: {
  fileId: string;
  color?: UserColor;
  imageZoom: number;
  onImageZoomChange: (next: number) => void;
  page?: number;
  regions?: Region[];
  citation?: OfficeCitation;
  /** Opened from the Trash: its trashed read is what shows. */
  trashed: boolean;
}) {
  const {
    data: read,
    error,
    isLoading,
    isError,
    refetch,
  } = useFile(fileId, {
    errorBoundary: false,
  });
  const { data: me } = useMe({ errorBoundary: false });
  // Deleted while this page showed it (Q39), its read answering
  // `item_deleted` or, to its trash readers, trashed: as a material's, its
  // last live read stays while this device holds unsent edits to it, the
  // editor under its deleted strip (useSourceSession).
  const deleted = !!deletedItemOf(error) || (!trashed && !!read?.trash);
  const shownLive = useRef<SourceFile | undefined>(undefined);
  if (read && !deleted) shownLive.current = read;
  const deletedDocs = deletedTarget(me?.id, true, fileId);
  const deletedEdits = useDeletedEdits(
    deletedDocs,
    deleted && !!shownLive.current
  );
  const kept =
    deleted && deletedEdits?.status !== 'none' ? shownLive.current : undefined;
  const file = kept ?? (deleted ? undefined : read);
  const refused = isRefusedRead(error);
  useShowDeleted(
    deletedEdits?.status === 'kept' ? deletedDocs : null,
    kept && { kind: kept.kind, name: kept.name }
  );
  useAccessLostNotice(true, fileId, {
    read: qk.file(fileId),
    refused: isAccessRefused(error) && !(trashed || deleted),
    workspaceId: shownLive.current?.workspaceId,
  });
  if (isLoading) return <FileLoading />;
  // A refusal ends what shows, as a material's does (Epo 2026-11-05).
  if ((refused || deleted) && !kept) return <UnavailableItem />;
  if (!file && isError)
    return (
      <FileError
        errorId={unexpectedErrorId(error)}
        onRetry={() => void refetch()}
      />
    );
  if (file && fileIsIngesting(file.status) && !file.hasBytes) {
    const waiting = file.status === 'pending';
    return (
      <div className="grid h-full place-items-center">
        <div className="flex w-64 -translate-y-1/2 flex-col items-center gap-3">
          <Icon className="non-scaling-svg size-7" name="ai" />
          <p>
            {waiting
              ? m.files_pending_named({ name: file.name })
              : m.files_processing_named({ name: file.name })}
          </p>
          <ProgressBar
            className="w-full"
            showLabel
            tone={color}
            value={file.ingestPct ?? 0}
          />
        </div>
      </div>
    );
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* An old Office file being converted says so in its pane instead.
       * One opened from the Trash shows the trash strip alone. */}
      {file &&
        !file.trash &&
        fileIsIngesting(file.status) &&
        file.hasBytes &&
        !legacyOfficeTarget(file.name) && (
          <FileBanner
            message={
              file.status === 'pending'
                ? m.files_pending_named({ name: file.name })
                : m.files_processing_named({ name: file.name })
            }
          />
        )}
      {file && !file.trash && <FileNotIndexedBanner file={file} />}
      <div className="relative min-h-0 flex-1 overflow-auto">
        <FileViewer
          citation={citation}
          file={file ?? null}
          imageZoom={imageZoom}
          onImageZoomChange={onImageZoomChange}
          page={page}
          regions={regions}
        />
      </div>
    </div>
  );
}
