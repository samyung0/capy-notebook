import { useCallback, useContext, useEffect, useRef, useState } from 'react';
import { ApiError } from '@/api/client';
import {
  loadQuizAnswer,
  useCheckQuizQuestion,
  useMaterial,
  useQuiz,
} from '@/api/hooks';
import type { Material } from '@/api/types';
import { FileBanner } from '@/components/banners/FileBanner';
import { isOutdatedBanner, SaveBanner } from '@/components/banners/SaveBanner';
import { itemEditingStopped } from '@/features/collaboration/itemRoom';
import { itemSaveState } from '@/features/collaboration/LiveItemControls';
import { NoteSeatContext } from '@/features/collaboration/noteSeat';
import { SlowedOpenLine } from '@/features/collaboration/SlowedOpen';
import { useLendUndo } from '@/features/collaboration/undo';
import { useNearScreen } from '@/features/collaboration/useNearScreen';
import { LiveFlashcards } from '@/features/flashcards/LiveFlashcards';
import { useLiveSetCards } from '@/features/flashcards/liveReads';
import { StudyBody } from '@/features/flashcards/StudyBody';
import {
  type FlashcardsElement,
  flashcardsElementToCards,
} from '@/features/materials/document';
import { SourcesLine } from '@/features/materials/MaterialAttributionFooter';
import {
  RemovedAssetsContext,
  useRemovedAssets,
} from '@/features/materials/MediaAssetView';
import type { NoteEditorStatus } from '@/features/notes/editorMode';
import { AttemptBody } from '@/features/quizzes/AttemptBody';
import { useLiveQuizQuestions } from '@/features/quizzes/liveQuizReads';
import {
  useQuizQuestions,
  useQuizRooms,
} from '@/features/quizzes/liveQuizRooms';
import { QuizForm, QuizRecovery } from '@/features/quizzes/QuizForm';
import { QuizQuestionList } from '@/features/quizzes/QuizPage';
import { type QuizRunControl, useMemoryRun } from '@/features/quizzes/quizRun';
import { m } from '@/i18n';
import { cn } from '@/lib/cn';
import { OpenLinkContext } from '@/lib/openLink';
import { EmbedLoading, type EmbedProps, EmbedUnavailable } from './EmbedView';
import { useReportEmbedState } from './embedStatus';

/* A note's embedded quiz or flashcard set inside the app, read through the
   account. View studies it in place (a quick check: nothing is recorded) and
   follows the item's live room. Edit edits it in place through its live
   rooms, joined while the block is near the screen (live-items). */

type OwnedProps = EmbedProps & {
  /** In an editing note: the block waits as a skeleton until its item is the
   * note's own (a pasted block until the collaboration service repoints it
   * to a copy, a restored one until the query reloads). */
  ownerId?: string;
};

/** A read no wait can fix (Q916): the item is gone (404) or its content
 * cannot be read (422). A trashed one (410) comes back with Undo's restore,
 * and a failed connection is tried again, so those keep the skeleton. */
const unreadable = (error: Error | null) =>
  error instanceof ApiError && (error.status === 404 || error.status === 422);

const waitingForOwn = (
  ownerId: string | undefined,
  error: Error | null,
  data: { parentMaterialId?: string } | undefined
) =>
  !!ownerId &&
  (error ? !unreadable(error) : !!data && data.parentMaterialId !== ownerId);

const setCards = (material: Material) =>
  flashcardsElementToCards(
    material.content.value.find(
      (node): node is FlashcardsElement => node.type === 'flashcards'
    ) ?? { children: [], id: '', type: 'flashcards' }
  );

/** A reference names one of the embed catalog's item kinds; another fails
 * loudly instead of drawing as some other kind (AppEmbed.test.tsx). */
function unknownKind(refKind: never): never {
  throw new Error(`No embed for the material kind ${String(refKind)}`);
}

/** `live` off (the workspace canvas, Epo 2026-11-09): the quiz or set is drawn
 * from its fetched snapshot and never joins its room, refetched when the block
 * comes into view instead; a note's embed keeps its room while near the screen. */
export function AppEmbedView({
  materialId,
  refKind,
  ownerId,
  live = true,
  fill,
}: OwnedProps & {
  live?: boolean;
  /** A canvas card: a set's card face takes the room the card has. */
  fill?: boolean;
}) {
  switch (refKind) {
    case 'quiz':
      return <QuizView live={live} materialId={materialId} ownerId={ownerId} />;
    case 'flashcards':
      return (
        <SetGate materialId={materialId} ownerId={ownerId}>
          {(material, refresh) => (
            <LiveSetStudy
              fill={fill}
              live={live}
              material={material}
              refresh={refresh}
            />
          )}
        </SetGate>
      );
    default:
      return unknownKind(refKind);
  }
}

/** A set in a note's View: its room joins while the block is near the
 * screen, as in Edit (REVIEW5 S5). */
function LiveSetStudy({
  fill,
  material,
  live = true,
  refresh,
}: {
  fill?: boolean;
  material: Material;
  live?: boolean;
  refresh?: () => unknown;
}) {
  const box = useRef<HTMLDivElement>(null);
  const { near, entered } = useNearScreen(box);
  const inside = useContext(NoteSeatContext);
  const cards = useLiveSetCards(material.id, setCards(material), live && near, {
    inside,
    wake: entered,
  });
  useRefreshOnEnter(live, entered, refresh);
  return (
    <div className={cn(fill && 'h-full')} ref={box}>
      <StudyBody
        cards={cards}
        embedded
        fill={fill}
        name=""
        onRate={() => undefined}
        provenance={material.provenance}
        trail={[]}
      />
    </div>
  );
}

function LiveSetEdit({
  materialId,
  onEmpty,
}: {
  materialId: string;
  onEmpty?: () => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const { near, entered } = useNearScreen(box);
  const inside = useContext(NoteSeatContext);
  // The note's header says whether its edits are saved (embedStatus).
  const report = useReportEmbedState();
  const onStatusChange = useCallback(
    (status: NoteEditorStatus | null) => report(status?.saveState ?? null),
    [report]
  );
  return (
    <div ref={box}>
      <LiveFlashcards
        compact
        enabled={near}
        inside={inside}
        onEmpty={onEmpty}
        onStatusChange={onStatusChange}
        setId={materialId}
        showTitle={false}
        showUndo={false}
        title=""
        wake={entered}
      />
    </div>
  );
}

export function AppEmbedEdit({
  materialId,
  refKind,
  ownerId,
  onEmpty,
}: OwnedProps & {
  /** Removing the last question or card removes the block instead; without it
   * (a canvas card) the last one stays. */
  onEmpty?: () => void;
}) {
  switch (refKind) {
    case 'quiz':
      return (
        <QuizGate materialId={materialId} ownerId={ownerId}>
          {(quiz) => (
            <>
              <EmbedQuizEditor
                onEmpty={onEmpty}
                quizId={materialId}
                writer={quiz.canEditContent}
              />
              <SourcesLine className="mt-3" provenance={quiz.provenance} />
            </>
          )}
        </QuizGate>
      );
    case 'flashcards':
      return (
        <SetGate materialId={materialId} ownerId={ownerId}>
          {(material) => (
            <>
              <LiveSetEdit materialId={materialId} onEmpty={onEmpty} />
              <SourcesLine className="mt-3" provenance={material.provenance} />
            </>
          )}
        </SetGate>
      );
    default:
      return unknownKind(refKind);
  }
}

function QuizGate({
  materialId,
  ownerId,
  children,
}: {
  materialId: string;
  ownerId?: string;
  children: (
    quiz: NonNullable<ReturnType<typeof useQuiz>['data']>,
    refresh: () => unknown
  ) => React.ReactNode;
}) {
  const { data, error, isPending, isError, refetch } = useQuiz(materialId, {
    errorBoundary: false,
  });
  const removed = useRemovedAssets(data?.removedAssetIds, refetch);
  if (waitingForOwn(ownerId, error, data)) return <EmbedLoading />;
  if (isError) return <EmbedUnavailable />;
  if (isPending || !data) return <EmbedLoading />;
  return (
    <RemovedAssetsContext.Provider value={removed}>
      {children(data, refetch)}
    </RemovedAssetsContext.Provider>
  );
}

function SetGate({
  materialId,
  ownerId,
  children,
}: {
  materialId: string;
  ownerId?: string;
  children: (material: Material, refresh: () => unknown) => React.ReactNode;
}) {
  const { data, error, isPending, isError, refetch } = useMaterial(materialId, {
    errorBoundary: false,
  });
  const removed = useRemovedAssets(data?.removedAssetIds, refetch);
  if (waitingForOwn(ownerId, error, data)) return <EmbedLoading />;
  if (isError) return <EmbedUnavailable />;
  if (isPending || !data) return <EmbedLoading />;
  return (
    <RemovedAssetsContext.Provider value={removed}>
      {children(data, refetch)}
    </RemovedAssetsContext.Provider>
  );
}

/** A snapshot embed (`live` off) refetches when its block comes back into view and
 * when the window regains focus (the app's queries never refetch on focus by
 * themselves). The observer's first call counts the mount's own entry, which the gate
 * has just read, so refetching starts from the second. */
function useRefreshOnEnter(
  live: boolean,
  entered: number,
  refresh?: () => unknown
) {
  useEffect(() => {
    if (live || !refresh || entered <= 1) return;
    void refresh();
  }, [entered, live, refresh]);
  useEffect(() => {
    if (live || !refresh) return;
    const focused = () => void refresh();
    window.addEventListener('focus', focused);
    return () => window.removeEventListener('focus', focused);
  }, [live, refresh]);
}

function QuizView({
  materialId,
  ownerId,
  live = true,
}: {
  materialId: string;
  ownerId?: string;
  live?: boolean;
}) {
  // An embedded quiz is graded and records nothing: its try lives only on
  // the page.
  const { mutateAsync: check } = useCheckQuizQuestion({ errorToast: false });
  const control = useMemoryRun(async (questionId, answers) => {
    const attempt = await check({
      answers,
      embedded: true,
      questionId,
      quizId: materialId,
    });
    const [question] = attempt.questions;
    return { correct: attempt.correct, question, total: attempt.total };
  });
  return (
    <QuizGate materialId={materialId} ownerId={ownerId}>
      {(quiz, refresh) => (
        <LiveQuizStudy
          control={control}
          live={live}
          quiz={quiz}
          refresh={refresh}
        />
      )}
    </QuizGate>
  );
}

/** A quiz in a note's View: its content room joins while the block is near
 * the screen, as in Edit (REVIEW5 S5). */
function LiveQuizStudy({
  quiz,
  control,
  live = true,
  refresh,
}: {
  quiz: NonNullable<ReturnType<typeof useQuiz>['data']>;
  control: QuizRunControl;
  live?: boolean;
  refresh?: () => unknown;
}) {
  const box = useRef<HTMLDivElement>(null);
  const { near, entered } = useNearScreen(box);
  const inside = useContext(NoteSeatContext);
  const questions = useLiveQuizQuestions(
    quiz.id,
    quiz.questions,
    live && near,
    { inside, wake: entered }
  );
  useRefreshOnEnter(live, entered, refresh);
  // A canvas card's URL names a drawing answer this quiz no longer has.
  const link = useContext(OpenLinkContext);
  const opened = link?.opened;
  const missing =
    !!opened &&
    !questions.some((question) =>
      question.parts.some((part) => part.id === opened)
    );
  useEffect(() => {
    if (missing) link?.gone();
  }, [missing]);
  return (
    <div ref={box}>
      <AttemptBody
        control={control}
        embedded
        loadAnswer={(id) => loadQuizAnswer(quiz.id, id)}
        name=""
        provenance={quiz.provenance}
        questions={questions}
        trail={[]}
      />
    </div>
  );
}

/** A note's quiz in Edit: its live rooms while the block is near the screen
 * (and while edits wait for the server), its questions editing in place as
 * on the quiz page; removing the last question removes the block. */
function EmbedQuizEditor({
  quizId,
  onEmpty,
  writer,
}: {
  quizId: string;
  onEmpty?: () => void;
  /** The quiz's read says this person may edit it: its keys token is asked
   * beside the content's, as on the quiz page (Epo 2026-11-30). */
  writer: boolean;
}) {
  const box = useRef<HTMLDivElement>(null);
  const { near, entered } = useNearScreen(box);
  const inside = useContext(NoteSeatContext);
  const [held, setHeld] = useState(false);
  const rooms = useQuizRooms(quizId, {
    edit: true,
    enabled: near || held,
    inside,
    wake: entered,
    writer,
  });
  useEffect(() => {
    setHeld(rooms.status === 'syncing' || rooms.status === 'offline');
  }, [rooms.status]);
  const questions = useQuizQuestions(rooms.content?.doc, rooms.keys?.doc);
  // Only while QuizForm shows: a room stopped or read-only takes no Undo.
  const editable =
    rooms.status !== 'unavailable' &&
    !rooms.recovery &&
    rooms.ready &&
    rooms.access !== 'read' &&
    !!rooms.content &&
    !!rooms.keys &&
    !itemEditingStopped(rooms);
  useLendUndo(editable ? rooms.undo : null);
  // The note's header says whether its edits are saved (embedStatus).
  const report = useReportEmbedState();
  const saveState = rooms.recovery
    ? 'error'
    : itemSaveState(rooms.status, rooms.offline, rooms.sending);
  useEffect(() => report(saveState), [report, saveState]);
  return (
    <div ref={box}>
      {rooms.status === 'unavailable' ? (
        <EmbedUnavailable />
      ) : rooms.recovery ? (
        <QuizRecovery recovery={rooms.recovery} rooms={rooms} />
      ) : rooms.ready && rooms.access === 'read' ? (
        // A room read-only for this writer (a block this version cannot
        // edit, a frozen account) shows the questions to read.
        <div className="grid gap-4">
          {rooms.readOnlyCode === 'unsupported_block' && (
            <FileBanner message={m.editor_unsupported_block_strip()} />
          )}
          <QuizQuestionList disabled questions={questions} />
        </div>
      ) : rooms.ready && rooms.content && rooms.keys ? (
        <div className="grid gap-4">
          {rooms.offline ? (
            <SaveBanner state={rooms.offline} />
          ) : (
            rooms.held && (
              <SaveBanner
                onDiscard={rooms.held.discard}
                onRetry={rooms.held.retry}
                retrying={rooms.held.retrying}
                state="unsynced"
              />
            )
          )}
          {itemEditingStopped(rooms) ? (
            <QuizQuestionList disabled questions={questions} showAnswerKey />
          ) : (
            <QuizForm
              content={rooms.content.doc}
              keys={rooms.keys.doc}
              onEmpty={onEmpty}
              questions={questions}
              quizId={quizId}
              status={rooms.status}
              undo={rooms.undo}
            />
          )}
        </div>
      ) : isOutdatedBanner(rooms.offline) ? (
        // Refused as outdated before it synced: nothing of the rooms to show.
        <SaveBanner state="outdated" />
      ) : (
        <div className="flex flex-col gap-2">
          <EmbedLoading />
          <SlowedOpenLine slowed={rooms.slowed} />
        </div>
      )}
    </div>
  );
}
