import {
  useCanGoBack,
  useNavigate,
  useParams,
  useRouter,
} from '@tanstack/react-router';
import {
  useAttempt,
  useCards,
  useFlashcardSet,
  useMe,
  useRateReviewItem,
} from '@/api/hooks';
import { isMissing } from '@/api/queryClient';
import { PagePanel, StudyPanel } from '@/components/app/layout';
import { QueryPausedState } from '@/components/app/QueryPausedState';
import { WorkspaceError } from '@/components/app/WorkspaceError';
import { Skeleton } from '@/components/ui/feedback';
import { userToast } from '@/components/ui/userToast';
import { ItemFilms } from '@/features/films/ItemFilms';
import { useKeptFlashcardRun } from '@/features/flashcards/flashcardRun';
import { useLiveSetCards } from '@/features/flashcards/liveReads';
import { StudyBody } from '@/features/flashcards/StudyBody';
import type { FlashcardContent } from '@/features/materials/blocks';
import {
  RemovedAssetsContext,
  useRemovedAssets,
} from '@/features/materials/MediaAssetView';
import { blockHomeCrumb } from '@/features/quizzes/crumbs';
import { useTopicNames } from '@/features/study/useTopicNames';
import { m } from '@/i18n';
import { cardCountBucket, flashcardsStudySource, track } from '@/lib/analytics';
import { SRS_RATINGS } from '@/lib/srs';

const NO_CARDS: FlashcardContent[] = [];

/** `/flashcards/$flashcardSetId`, inside the app. Shared links open the public
 * page instead (src/share/SharedFlashcards.tsx). A card film the reader's own
 * access refuses plays through the set (ItemFilms). */
export default function FlashcardStudy() {
  const params = useParams({ strict: false });
  const setId = (params as { flashcardSetId: string }).flashcardSetId;
  return (
    <ItemFilms materialId={setId}>
      <Study key={setId} setId={setId} />
    </ItemFilms>
  );
}

function Study({ setId }: { setId: string }) {
  const {
    data: set,
    fetchStatus: setFetchStatus,
    isFetchedAfterMount: setFetched,
    error: setError,
    refetch: refetchSet,
  } = useFlashcardSet(setId, { errorBoundary: 'unlessMissing', fresh: true });
  const {
    data: cards,
    fetchStatus: cardsFetchStatus,
    isFetchedAfterMount: cardsFetched,
    error: cardsError,
  } = useCards(setId, { errorBoundary: 'unlessMissing', fresh: true });
  // The study session follows the set's live room (Epo 2026-10-10): edits
  // show as they land, added cards join the end of the session.
  const liveCards = useLiveSetCards(setId, cards ?? NO_CARDS, !!cards);
  // Kept per user: another account on this browser starts its own run.
  const { data: me } = useMe();
  const kept = useKeptFlashcardRun(me?.id ?? '', setId, liveCards);
  const { mutateAsync: rateItem } = useRateReviewItem();
  const topic = useTopicNames(set?.workspaceId)(setId);
  const navigate = useNavigate();
  const router = useRouter();
  const canGoBack = useCanGoBack();
  const removed = useRemovedAssets(set?.removedAssetIds, refetchSet);

  if (setFetchStatus === 'paused' || cardsFetchStatus === 'paused') {
    return (
      <PagePanel>
        <QueryPausedState className="h-full" />
      </PagePanel>
    );
  }
  // Other failures without data go to the error boundary.
  if (isMissing(setError) || isMissing(cardsError))
    return (
      <WorkspaceError backLabel={m.flashcards_back_to()} backTo="/flashcards" />
    );
  if (!set || !cards || !setFetched || !cardsFetched || !me)
    return (
      <StudyPanel>
        <div className="h-full p-6">
          <Skeleton className="h-full w-full" />
        </div>
      </StudyPanel>
    );

  return (
    <RemovedAssetsContext.Provider value={removed}>
      {/* No Clone here (Epo 2026-12-03, "hide clone on flashcard as well"). */}
      <StudyBody
        cards={liveCards}
        frame={StudyPanel}
        name={set.name}
        onBack={() =>
          canGoBack ? router.history.back() : void navigate({ to: '/files' })
        }
        onFinished={(total) =>
          track('flashcards_study_finished', {
            cardCountBucket: cardCountBucket(total),
            source: flashcardsStudySource(window.location.pathname),
          })
        }
        onRate={(card, rating, attempt, run) => {
          // Every reader records their own progress, except in a set embedded in
          // a note, which records nothing; the server keeps the attempt for a
          // workspace set, and this browser the run to resume.
          if (set.parentMaterialId) return;
          kept.keep(run);
          // One toast however many ratings fail in a row.
          void rateItem({
            attempt,
            itemId: card.id,
            materialId: setId,
            rating: SRS_RATINGS.indexOf(rating) + 1,
          }).catch(() =>
            userToast({
              id: 'flashcard-review-failed',
              title: m.flashcards_review_failed(),
              variant: 'error',
            })
          );
        }}
        onRestart={kept.forget}
        provenance={set.provenance}
        resume={set.parentMaterialId ? undefined : kept.resume}
        topic={topic}
        trail={[blockHomeCrumb(set)]}
        usePrevious={
          set.workspaceId && !set.parentMaterialId
            ? usePreviousAttempt
            : undefined
        }
      />
    </RemovedAssetsContext.Provider>
  );
}

/** A recorded run's attempt read back for the set's attempt before it. */
function usePreviousAttempt(attemptId: string) {
  const { data } = useAttempt(attemptId, { errorBoundary: false });
  return data?.previous;
}
