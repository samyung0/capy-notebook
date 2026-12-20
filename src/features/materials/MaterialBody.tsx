/* A note's, quiz's or set's body with its editors (Plate, the quiz editor),
 * in its own chunk: CenterContent loads it only when a material opens, so a
 * file's pane never downloads them (bench/app-load 2026-12-07). */
import {
  hashKey,
  type InfiniteData,
  type QueryClient,
  useQueryClient,
} from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import {
  type ComponentProps,
  lazy,
  type ReactNode,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  deletedItemOf,
  isApiError,
  isMaterialContentUnreadable,
  qk,
} from '@/api/client';
import {
  materialTokenQuery,
  useMaterial,
  useMaterials,
  useMe,
} from '@/api/hooks';
import { answeredAt, freshAnswer } from '@/api/queryClient';
import type { ItemPage, Material, Provenance } from '@/api/types';
import { AppErrorBoundary } from '@/components/app/AppErrorBoundary';
import { TabContent } from '@/components/app/tabPanel';
import { FileBanner } from '@/components/banners/FileBanner';
import { SaveBanner } from '@/components/banners/SaveBanner';
import { FloatingBarContext } from '@/components/ui/floatingBarContext';
import {
  isAccessRefused,
  isRefusedRead,
  useAccessLostNotice,
} from '@/features/collaboration/accessLostNotice';
import {
  copyLabel,
  dropDeletedCopies,
  keepsCopyOf,
  type RoomCopy,
  useKeepMaterialCopy,
  useMaterialCopy,
  useRoomSeed,
} from '@/features/collaboration/deviceCopy';
import {
  deletedTarget,
  discardDeleted,
  useDeletedEdits,
} from '@/features/collaboration/lostEdits';
import type { PresenceConnection } from '@/features/collaboration/presence';
import { warmSocket, warmTabSocket } from '@/features/collaboration/warmSocket';
import {
  FileError,
  FileLoading,
  StorageFullBanner,
  UnavailableItem,
} from '@/features/files/FileStates';
import { ItemFilms } from '@/features/films/ItemFilms';
import { FlashcardGrid } from '@/features/flashcards/FlashcardGrid';
import { LiveFlashcards } from '@/features/flashcards/LiveFlashcards';
import { useLiveSetCards } from '@/features/flashcards/liveReads';
import {
  EditDetailsAction,
  ItemAction,
  MaterialMeta,
} from '@/features/materials/ItemActions';
import { MaterialBanner } from '@/features/materials/MaterialBanner';
import type { ReadOnlyCode } from '@/features/notes/collaborationEvents';
import type { NoteEditorStatus } from '@/features/notes/editorMode';
import { useLiveQuizQuestions } from '@/features/quizzes/liveQuizReads';
import {
  QuizEditor,
  QuizPaneTitle,
  QuizReadSplit,
} from '@/features/quizzes/QuizEditor';
import { QuizPreviewButton } from '@/features/study/assignments/PreviewButton';
import { m } from '@/i18n';
import { cn } from '@/lib/cn';
import { unexpectedErrorId } from '@/lib/errors';
import { dropDeviceCopies } from '@/lib/sourceCache';
import { forgetAssetChecks } from './assetLoader';
import type { MaterialDocument } from './document';
import { HeavyMaterialGate } from './HeavyMaterialGate';
import { type HeavyMaterialChoice, heavyMaterial } from './heavyDocument';
import { SourcesLine } from './MaterialAttributionFooter';
import { MaterialLoading } from './MaterialLoading';
import { RemovedAssetsContext, useRemovedAssets } from './MediaAssetView';
import { MermaidMaterialView } from './MermaidMaterialView';
import { DocumentAttribution, loadPreview, NoteBody } from './NoteBody';
import type { NoteCitationTarget } from './openItem';
import { useShowDeleted } from './shownDeleted';
import { storedCards, storedQuestions } from './storedItems';

/* A standalone mindmap's or diagram's live editor: CodeMirror, no Plate. */
const MermaidMaterialEditor = lazy(
  () => import('@/features/notes/blocks/MermaidMaterialEditor')
);

/* The static renderer of what is not a note (a note's is in NoteBody). */
const MaterialPreview = lazy(() =>
  loadPreview().then((module) => ({ default: module.MaterialPreview }))
);

/** The kind the cached Files page list gives a standalone material, so a
 * read that fails can still name it. */
function listedKind(queryClient: QueryClient, id: string) {
  for (const [, data] of queryClient.getQueriesData<InfiniteData<ItemPage>>({
    queryKey: qk.itemsRoot,
  })) {
    for (const page of data?.pages ?? []) {
      for (const item of page.items) {
        if (item.type === 'material' && item.material.id === id)
          return item.material.kind;
      }
    }
  }
}

const UNREADABLE_TITLES: Partial<Record<Material['kind'], () => string>> = {
  flashcards: m.material_decode_flashcards_title,
  quiz: m.material_decode_quiz_title,
};

/** Gates the fetch on a confirmation when the list metadata says the document
 * is heavy. The weight comes from the already-cached material list, so nothing
 * of the document itself is downloaded before the reader chooses. Keyed by
 * material id at the call site: resetting the choice in an effect would let the
 * next document start fetching for the render before the reset lands. */
export function MaterialBody({
  centerQuiz,
  citation,
  materialId,
  workspaceId,
  allowExternalAssets,
  onEditorStatusChange,
  onPresenceChange,
  readOnly,
  target,
  trashed,
}: {
  centerQuiz: boolean;
  citation?: NoteCitationTarget;
  materialId: string;
  workspaceId: string;
  allowExternalAssets: boolean;
  onEditorStatusChange: (status: NoteEditorStatus | null) => void;
  onPresenceChange: (connections: PresenceConnection[] | null) => void;
  readOnly: boolean;
  target?: string;
  trashed: boolean;
}) {
  const { data: materials, isPending } = useMaterials(workspaceId);
  const queryClient = useQueryClient();
  const [choice, setChoice] = useState<HeavyMaterialChoice | null>(null);

  // Wait for the list before deciding. Rendering first and gating afterwards
  // would download the very document the gate exists to avoid, then throw the
  // mounted editor away.
  if (workspaceId && isPending) return <MaterialLoading />;

  const reference = materials?.find((entry) => entry.id === materialId);
  const heavy = heavyMaterial(reference);
  if (heavy && !choice) {
    return (
      <HeavyMaterialGate
        material={heavy}
        onChoose={setChoice}
        title={reference?.title ?? 'This note'}
      />
    );
  }

  return (
    <MaterialContent
      allowExternalAssets={allowExternalAssets}
      centerQuiz={centerQuiz}
      citation={citation}
      forceReadOnly={readOnly || choice === 'readOnly'}
      key={materialId}
      kind={reference?.kind ?? listedKind(queryClient, materialId)}
      materialId={materialId}
      onEditorStatusChange={onEditorStatusChange}
      onPresenceChange={onPresenceChange}
      staticNote={choice === 'readOnly'}
      target={target}
      trashed={trashed}
    />
  );
}

/** A set's View: the stored cards, then the room's as they change. */
function LiveSetGrid({
  material,
  action,
  live,
  meta,
  openCardId,
}: {
  material: Material;
  action: ReactNode;
  meta: ReactNode;
  /** Off for a set opened from the Trash: its stored cards only. */
  live: boolean;
  /** A card to open at once (a link to it). */
  openCardId?: string;
}) {
  const cards = useLiveSetCards(
    material.id,
    storedCards(material.content),
    live
  );
  return (
    <FlashcardGrid
      action={action}
      cards={cards}
      meta={meta}
      openCardId={openCardId}
      title={material.title}
    />
  );
}

/** The material's view or editor. Every media block in it knows the images
 * and audio it shows that are gone (deleted by their uploader, M16) and shows
 * them as removed; an embedded quiz or set provides its own (AppEmbed). A film
 * it links that the reader's own access refuses plays through it (ItemFilms). */
export function MaterialContent(
  props: ComponentProps<typeof MaterialContentBody>
) {
  const { data, refetch } = useMaterial(props.materialId, {
    errorBoundary: false,
  });
  const removed = useRemovedAssets(data?.removedAssetIds, refetch);
  return (
    <RemovedAssetsContext.Provider value={removed}>
      <ItemFilms materialId={props.materialId}>
        <MaterialContentBody {...props} />
      </ItemFilms>
    </RemovedAssetsContext.Provider>
  );
}

function MaterialContentBody({
  centerQuiz,
  kind,
  materialId,
  allowExternalAssets,
  forceReadOnly,
  onEditorStatusChange,
  onPresenceChange,
  staticNote = false,
  target,
  citation,
  trashed = false,
}: {
  centerQuiz: boolean;
  /** The kind the opening list or route knows, for a read that fails. */
  kind?: Material['kind'];
  materialId: string;
  allowExternalAssets: boolean;
  forceReadOnly: boolean;
  onEditorStatusChange: (status: NoteEditorStatus | null) => void;
  /** The room's other editors, for the header's avatar group. */
  onPresenceChange?: (connections: PresenceConnection[] | null) => void;
  /** A heavy note opened read-only: View paints the projection and never
   * joins the room, as the gate promises (REVIEW5 S3). */
  staticNote?: boolean;
  /** A question or card to bring into view once the material shows. */
  target?: string;
  /** A chat citation's passage to show once a note paints (Q593). */
  citation?: NoteCitationTarget;
  /** Opened from the Trash: its stored content, joining no room or study. */
  trashed?: boolean;
}) {
  // Nothing of a trashed item's own beyond its read, as a heavy note's.
  const isStatic = staticNote || trashed;
  const {
    data: loaded,
    dataUpdatedAt,
    error,
    isPending,
    refetch,
  } = useMaterial(materialId, {
    errorBoundary: false,
  });
  // The open room turned read-only (a frozen account, an owner at its storage
  // limit, a block this version cannot edit): view mode under a grey strip
  // saying why; unsaved edits are discarded.
  const [readOnly, setReadOnly] = useState<ReadOnlyCode | 'access' | null>(
    null
  );
  // When this person last lost editing here (`readOnly` 'access').
  const loweredAt = useRef(0);
  const lower = useCallback(() => {
    loweredAt.current = Date.now();
    setReadOnly('access');
  }, []);
  const queryClient = useQueryClient();
  const onReadOnly = useCallback(
    (code?: ReadOnlyCode) => {
      // Read-only views draw the read, so it follows. A room's refusal asks for
      // none: only a refused read ends what shows.
      if (code !== 'access_lost')
        void queryClient.invalidateQueries({
          queryKey: qk.material(materialId),
        });
      if (code) setReadOnly(code);
      else lower();
    },
    [lower, materialId, queryClient]
  );
  // When the item's read last answered a fetch: a cache write (a mutation's
  // rollback) is no answer.
  const readAnswered = () =>
    answeredAt(
      queryClient
        .getQueryCache()
        .get<unknown, unknown>(hashKey(qk.material(materialId)))
    );
  // Its read answered fresh as the page opened (a preload, the route's
  // loader), not kept from an earlier visit.
  const [openedAt] = useState(Date.now);
  const [openedLive] = useState(() =>
    freshAnswer(
      queryClient
        .getQueryCache()
        .get<unknown, unknown>(hashKey(qk.material(materialId)))
    )
  );
  const overBar = useContext(FloatingBarContext);
  // The static renderer ahead of the paint, for a note or what may turn out to
  // be one: no other kind draws it.
  useEffect(() => {
    if (!kind || kind === 'note') void loadPreview();
  }, [kind]);
  const { data: me } = useMe({ errorBoundary: false });
  // A heavy note opened read-only reads nothing of its own beyond its read.
  const seed = useRoomSeed(materialId, isStatic ? null : me?.id);
  // A note's room token beside its read, not a round trip behind it. Its editor
  // and a viewer's read channel (liveNoteRead) both start from this request. A
  // refusal stays quiet here: the read says what shows.
  const opensNote = !isStatic && (kind === 'note' || seed?.row.kind === 'note');
  const noteOpen = useRef(false);
  useEffect(() => {
    if (!opensNote) return;
    const token = materialTokenQuery(materialId);
    noteOpen.current = true;
    // The tab's socket opens beside the token, or as it answers (its URL),
    // while the editor's code loads (Epo 2026-11-30); the hold gives way
    // as the note's room attaches, or goes with the page.
    let release = warmTabSocket();
    let live = true;
    queryClient.fetchQuery(token).then(
      ({ url }) => {
        if (!live) return;
        release();
        release = warmSocket(url);
      },
      // No room follows a refused token (the read says what shows).
      () => release()
    );
    // A read token nothing took goes with the note: an editor mounted later, this
    // person raised meanwhile, would start from it.
    return () => {
      live = false;
      release();
      noteOpen.current = false;
      const drop = () => {
        if (
          !noteOpen.current &&
          queryClient.getQueryData(token.queryKey)?.access === 'read'
        )
          queryClient.removeQueries({ queryKey: token.queryKey });
      };
      drop();
      queryClient
        .getQueryCache()
        .find({ queryKey: token.queryKey })
        ?.promise?.then(drop, () => undefined);
    };
  }, [materialId, opensNote, queryClient]);
  // An item's last read, painting until this one answers.
  const copied = useMaterialCopy(materialId, isStatic ? null : me?.id);
  const refused = isRefusedRead(error);
  // Deleted (Q39): its read answers `item_deleted`, or to its trash readers
  // (its payer, the workspace's owner) the trashed item, here on a page not
  // opened from the Trash.
  const deleted = !!deletedItemOf(error) || (!trashed && !!loaded?.trash);
  // No access, or gone: what this device kept of it goes too, but a deleted
  // item's while this device holds edits to it (`dropDeletedCopies`).
  const lost =
    deleted ||
    (isApiError(error) && (error.status === 403 || error.status === 404));
  const owner = me?.id;
  useEffect(() => {
    if (!lost) return;
    if (deleted) void dropDeletedCopies(owner, materialId);
    else void dropDeviceCopies(materialId);
    // Every asset is checked again before it shows (assetLoader.ts).
    forgetAssetChecks();
  }, [lost, deleted, owner, materialId]);
  // Deleted while this page showed it, live or from its device copy: that
  // stays, read-only, while this device holds unsent edits to it (`kept`),
  // shown to copy until Discard (a note's drawn from them, as its Download
  // draws them); with none it is unavailable as any refusal.
  const shownLive = useRef<Material | undefined>(undefined);
  const showing = loaded ?? copied;
  if (!deleted && showing) shownLive.current = showing;
  const shown = shownLive.current;
  const deletedDocs = deletedTarget(
    me?.id,
    false,
    materialId,
    shown?.kind === 'quiz'
  );
  const deletedEdits = useDeletedEdits(
    deletedDocs,
    deleted && !!shown,
    shown?.kind === 'note'
  );
  const keptDeleted =
    deleted && deletedEdits?.status !== 'none' ? shown : undefined;
  // A deleted note's kept edits drawn from the stored rows alone, as its
  // Download draws them: what its strip says shows, and its Discard deletes.
  const deletedNote = deletedEdits?.status === 'kept' && deletedEdits.note;
  const drawnNote = useMemo(
    () =>
      keptDeleted && deletedNote
        ? {
            ...keptDeleted,
            content: { ...keptDeleted.content, value: deletedNote },
            contentOmitted: false,
          }
        : undefined,
    [keptDeleted, deletedNote]
  );
  // Its editor went: the header's save status with it.
  useEffect(() => {
    if (drawnNote) onEditorStatusChange(null);
  }, [drawnNote, onEditorStatusChange]);
  // A refusal ends what shows; a read that could not answer leaves it, an open
  // editor included.
  const material =
    keptDeleted ??
    (refused || deleted ? undefined : (loaded ?? copied ?? undefined));
  useKeepMaterialCopy(
    loaded?.kind === 'note' ? undefined : loaded,
    isStatic ? null : me?.id,
    copied
  );
  useShowDeleted(
    deletedEdits?.status === 'kept' ? deletedDocs : null,
    keptDeleted && { kind: keptDeleted.kind, name: keptDeleted.title }
  );
  // Kicked: it worked here, then its read refused the person access. Not for
  // one opened from the Trash or deleted (a trashed read kept), whose purge is
  // a deletion.
  useAccessLostNotice(false, materialId, {
    read: qk.material(materialId),
    refused: isAccessRefused(error) && !(trashed || deleted),
    workspaceId: shown?.workspaceId,
  });
  // Lowered after a live answer said this person may edit: the workspace's
  // read or the item's own says they may not now (a demotion's notice reads
  // them before the item's rooms close, 4403, and rejoin on a read token).
  // The editor goes before its rooms could say so, and it reads on under the
  // strip, as that token makes it. A full payer's storage takes no right
  // (its own strip, `storageFull`), and someone lowered while away opens with
  // no cue (D1). A refused read shows its own page instead.
  //
  // A live answer: the item's read answered on this page, or as it opened, not
  // its device copy nor a read kept from an earlier visit, which may hold last
  // visit's rights; nor a deleted item's (a trashed read has every right off).
  const live =
    loaded && !deleted && (openedLive || readAnswered() > openedAt)
      ? loaded.capabilities
      : undefined;
  const mayEdit = live && !forceReadOnly && live.canEdit;
  const editorShown = useRef(false);
  useEffect(() => {
    if (mayEdit === undefined || readOnly) return;
    if (mayEdit) editorShown.current = true;
    else if (editorShown.current) {
      editorShown.current = false;
      lower();
    }
  }, [lower, mayEdit, readOnly]);
  // A quiz or set lowered here edits again once a read after it says this
  // person may (Q642 C: its rooms turn editable at their next token, its
  // editor opening anew); a note or a diagram stays read-only until a reload,
  // and every kind keeps a code's strip (lost access, an unsupported block).
  const raisable = loaded?.kind === 'quiz' || loaded?.kind === 'flashcards';
  useEffect(() => {
    if (
      readOnly === 'access' &&
      raisable &&
      !forceReadOnly &&
      live?.canEditContent &&
      readAnswered() > loweredAt.current
    )
      setReadOnly(null);
    // A new read runs this again (`dataUpdatedAt`).
  }, [dataUpdatedAt, forceReadOnly, live, raisable, readOnly]);
  const noteBody = (loaded: Material | undefined, editing: boolean) => (
    <NoteBody
      allowExternalAssets={allowExternalAssets}
      citation={citation}
      editing={editing}
      material={loaded}
      materialId={materialId}
      onEditorStatusChange={onEditorStatusChange}
      onPresenceChange={onPresenceChange}
      onReadOnly={onReadOnly}
      owner={me?.id}
      seed={isStatic ? null : seed}
      staticNote={isStatic}
    />
  );
  // A device copy paints before its read answers, and while the read cannot
  // answer (the browser offline, the server down), until it refuses.
  // Keyed as the note below: the paint keeps its DOM as the read answers.
  if (!material && seed?.row.kind === 'note' && !(refused || deleted))
    return (
      <div className="flex h-full min-h-0 flex-col">
        <div className="min-h-0 flex-1" key="note">
          {noteBody(undefined, false)}
        </div>
      </div>
    );
  if (isPending && !material) {
    // Nothing shows for the few milliseconds the store takes.
    if (me && (seed === undefined || copied === undefined)) return null;
    return <MaterialLoading />;
  }
  if (!material) {
    return isMaterialContentUnreadable(error) ? (
      <FileError
        message={m.material_decode_body()}
        title={
          (kind && UNREADABLE_TITLES[kind]?.()) ?? m.material_decode_title()
        }
      />
    ) : refused || deleted ? (
      <UnavailableItem />
    ) : (
      <FileError
        errorId={unexpectedErrorId(error)}
        onRetry={() => void refetch()}
      />
    );
  }
  // The highest mode this reader may have; a deleted item's kept edits show
  // in its editor, which its room or the drawn note keeps read-only.
  const activeMode =
    !(forceReadOnly || (readOnly && !keptDeleted)) &&
    material.capabilities.canEditContent
      ? 'edit'
      : 'view';
  // Refused by its room, an editor stays mounted and read-only, showing what it
  // holds rather than the older read (Epo 2026-11-05), and so does a deleted
  // item's with unsent edits (Q39).
  const editorMounted =
    activeMode === 'edit' || readOnly === 'access_lost' || !!keptDeleted;
  const roomCopy: RoomCopy = {
    keep: me && keepsCopyOf(material) ? copyLabel(material, me.id) : undefined,
    seed,
  };
  // Its payer (whoever created it) at the storage limit opens it view-only
  // under a strip saying so (uploader pays). A deleted note's edits show under
  // the deleted strip; an item room's editor draws its own (`recovery`).
  const readOnlyStrip = keptDeleted ? (
    drawnNote &&
    deletedDocs && (
      <SaveBanner
        onDiscard={() => discardDeleted(deletedDocs)}
        state="deleted"
      />
    )
  ) : material.storageFull ? (
    <StorageFullBanner by={material.storageFull} />
  ) : (
    readOnly && (
      <FileBanner
        message={
          readOnly === 'unsupported_block'
            ? m.editor_unsupported_block_strip()
            : readOnly === 'access_lost'
              ? m.editor_access_lost()
              : m.editor_read_only_strip()
        }
      />
    )
  );
  if (drawnNote)
    return (
      <div className="flex h-full min-h-0 flex-col">
        {readOnlyStrip}
        <div className="min-h-0 flex-1" key="deleted-note">
          <NoteBody
            allowExternalAssets={false}
            editing={false}
            material={drawnNote}
            materialId={materialId}
            onEditorStatusChange={onEditorStatusChange}
            onReadOnly={onReadOnly}
            owner={me?.id}
            seed={null}
            staticNote
          />
        </div>
      </div>
    );
  // A deleted item's Preview and Practice need the server it is gone from.
  if (material.kind === 'quiz' && activeMode === 'edit') {
    return (
      <QuizEditor
        // Preview: the quiz as members get it (Epo 2026-11-15).
        action={
          !keptDeleted && (
            <>
              <QuizPreviewButton quizId={materialId} />
              <EditDetailsAction material={material} />
            </>
          )
        }
        banner={
          <MaterialBanner className="mb-5 rounded-card" material={material} />
        }
        copy={roomCopy}
        key={materialId}
        meta={<MaterialMeta className="mt-2.5" material={material} />}
        onPresenceChange={onPresenceChange}
        onReadOnly={onReadOnly}
        onStatusChange={onEditorStatusChange}
        practice={
          !keptDeleted && <PracticeButton kind="quiz" materialId={materialId} />
        }
        quizId={materialId}
        sources={
          <SourcesLine
            className={cn('pb-4', overBar && 'pb-20')}
            provenance={material.provenance}
          />
        }
        stored={storedQuestions(material.content)}
        target={target}
        title={material.title}
        topicId={material.topicId}
        workspaceId={material.workspaceId}
        writer={material.capabilities.canEditContent}
      />
    );
  }
  if (material.kind === 'flashcards') {
    return (
      <div className="flex h-full min-h-0 flex-col">
        {readOnly && readOnlyStrip}
        <div className="min-h-0 flex-1 overflow-auto">
          <MaterialBanner material={material} />
          <TabContent centered={centerQuiz}>
            {editorMounted ? (
              <LiveFlashcards
                action={
                  !keptDeleted && (
                    <>
                      <PracticeButton
                        kind="flashcards"
                        materialId={materialId}
                      />
                      <EditDetailsAction material={material} />
                    </>
                  )
                }
                copy={roomCopy}
                meta={<MaterialMeta className="mt-2.5" material={material} />}
                onPresenceChange={onPresenceChange}
                onReadOnly={onReadOnly}
                onStatusChange={onEditorStatusChange}
                openCardId={target}
                setId={materialId}
                stored={storedCards(material.content)}
                title={material.title}
              />
            ) : (
              <LiveSetGrid
                action={
                  !trashed && (
                    <>
                      <PracticeButton
                        kind="flashcards"
                        materialId={materialId}
                      />
                      <EditDetailsAction material={material} />
                    </>
                  )
                }
                live={!trashed}
                material={material}
                meta={<MaterialMeta className="mt-2.5" material={material} />}
                openCardId={target}
              />
            )}
            <SourcesLine
              className={cn('mt-16 pb-4', overBar && 'pb-20')}
              provenance={material.provenance}
            />
          </TabContent>
        </div>
      </div>
    );
  }

  if (
    (material.kind === 'mindmap' || material.kind === 'diagram') &&
    editorMounted
  )
    return (
      <div className="flex h-full min-h-0 flex-col">
        {readOnly && readOnlyStrip}
        <AppErrorBoundary resetKeys={[materialId, editorMounted]}>
          <Suspense fallback={<FileLoading />}>
            <MermaidMaterialEditor
              content={material.content}
              copy={roomCopy}
              kind={material.kind}
              materialId={materialId}
              onPresenceChange={onPresenceChange}
              onReadOnly={onReadOnly}
              onStatusChange={onEditorStatusChange}
              provenance={material.provenance}
              title={material.title}
            />
          </Suspense>
        </AppErrorBoundary>
      </div>
    );
  if (
    (material.kind === 'mindmap' || material.kind === 'diagram') &&
    activeMode === 'view'
  )
    return (
      <div className="flex h-full min-h-0 flex-col">
        {readOnlyStrip}
        <div className="min-h-0 flex-1 overflow-auto">
          <MermaidMaterialView
            content={material.content}
            material={{
              isStandalone: !material.workspaceId,
              kind: material.kind,
              title: material.title,
            }}
          />
          <DocumentAttribution material={material} />
        </div>
      </div>
    );

  return (
    <div className="flex h-full min-h-0 flex-col">
      {readOnlyStrip}
      <div className="min-h-0 flex-1" key="note">
        {material.kind === 'note' ? (
          noteBody(material, editorMounted)
        ) : (
          <div className="relative h-full min-h-0 overflow-auto">
            {material.kind === 'quiz' ? (
              <QuizPreview
                banner={
                  <MaterialBanner
                    className="mb-5 rounded-card"
                    material={material}
                  />
                }
                content={material.content}
                details={!trashed && <EditDetailsAction material={material} />}
                live={!trashed}
                meta={<MaterialMeta className="mt-2.5" material={material} />}
                provenance={material.provenance}
                quizId={materialId}
                target={target}
                title={material.title}
              />
            ) : (
              <Suspense fallback={<MaterialLoading />}>
                <MaterialPreview
                  content={material.content}
                  isStandalone={!material.workspaceId}
                  kind={material.kind}
                  title={material.title}
                />
                <DocumentAttribution material={material} />
              </Suspense>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

/** A quiz reads exactly like the quiz page, without taking answers. Its
 * questions come from the material already loaded, so this works offline.
 * Material reads carry learner questions with no answer key; only the quiz
 * editor loads the key. */
function QuizPreview({
  banner,
  content,
  details,
  live,
  meta,
  provenance,
  quizId,
  target,
  title,
}: {
  /** The quiz's cover, above its title. */
  banner: ReactNode;
  content: MaterialDocument;
  /** Edit details, after Practice. */
  details: ReactNode;
  /** Off for a quiz opened from the Trash: its stored questions only, and
   * no Study. */
  live: boolean;
  /** The line and tags under the title (MaterialMeta). */
  meta: ReactNode;
  provenance: Provenance | undefined;
  quizId: string;
  /** A question to scroll to, e.g. from a review summary. */
  target?: string;
  title: string;
}) {
  const overBar = useContext(FloatingBarContext);
  // Someone gone from editing to viewing keeps no answers on this device.
  useEffect(() => {
    void dropDeviceCopies(quizId, 'keys');
  }, [quizId]);
  // The stored questions paint first; the live room follows (live-items).
  const questions = useLiveQuizQuestions(
    quizId,
    storedQuestions(content),
    live
  );
  return (
    <>
      {/* The header names it for the eye; the page's one h1 stays its title. */}
      {!live && <h1 className="sr-only">{title}</h1>}
      <QuizReadSplit
        head={
          live && (
            <QuizPaneTitle
              action={
                <>
                  <PracticeButton kind="quiz" materialId={quizId} />
                  {details}
                </>
              }
              banner={banner}
              meta={meta}
              title={title}
            />
          )
        }
        paneClassName={cn(overBar && 'pb-20')}
        questions={questions}
        sources={
          <SourcesLine
            className={cn('pb-4', overBar && 'pb-20')}
            provenance={provenance}
          />
        }
        target={target}
      />
    </>
  );
}

/** Practice: a quiz's attempt or a set's study session, in View and Edit. */
function PracticeButton({
  kind,
  materialId,
}: {
  kind: 'quiz' | 'flashcards';
  materialId: string;
}) {
  const navigate = useNavigate();
  return (
    <ItemAction
      className="font-semibold text-link hover:text-link-hover [&>svg]:fill-current"
      icon="play"
      onClick={() =>
        kind === 'quiz'
          ? navigate({
              params: { quizId: materialId },
              to: '/quizzes/$quizId/attempt',
            })
          : navigate({
              params: { flashcardSetId: materialId },
              to: '/flashcards/$flashcardSetId',
            })
      }
    >
      {m.action_practice()}
    </ItemAction>
  );
}

/** No file open: the header row keeps the workspace picker, then the offline
 * and workspace status icons. No strip renders, since strips belong to a file.
 * `leading` null leaves the row's start empty (the rail carries Home). */
