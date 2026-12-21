import { useEffect, useRef, useState } from 'react';
import { useQuiz } from '@/api/hooks';
import type { InNote, NoteSeat } from '@/features/collaboration/noteSeat';
import { whileVisible } from '@/features/collaboration/whileVisible';
import type { LearnerQuestion } from '@/features/questions/types';
import type { ShownOrders } from './liveQuiz';

const NONE: LearnerQuestion[] = [];

/** A quiz file's questions as members would get them (a draft's on Publish,
 * one copied into a graded quiz): its stored questions followed live, and
 * only those with answers, which publishing freezes (D4). Undefined while the
 * quiz loads. */
export function useQuizFileQuestions(quizId: string) {
  const { data } = useQuiz(quizId, { errorBoundary: false, fresh: true });
  const stored = data?.questions ?? NONE;
  const live = useLiveQuizQuestions(quizId, stored, !!data);
  if (!data) return;
  const kept = new Set(stored.map((question) => question.id));
  return live.filter((question) => kept.has(question.id));
}

/**
 * A quiz's questions as a learner sees them, following its live content
 * document (Epo 2026-10-10, D9): the stored questions paint first, then the
 * room's once synced, then every edit as it lands. Readers join the content
 * document only, so no answer key reaches them; matching options and
 * ordering items come as the room's shuffled lists, outside Yjs (D3). The
 * room code (yjs, the provider) loads after first paint, so readers pay
 * nothing until then.
 */
export function useLiveQuizQuestions(
  quizId: string,
  stored: LearnerQuestion[],
  enabled = true,
  { inside, wake }: InNote = {}
): LearnerQuestion[] {
  const [live, setLive] = useState<LearnerQuestion[] | null>(null);
  // What shows now: a read keeps its options' shuffled order.
  const shown = useRef(stored);
  shown.current = live ?? stored;
  // A room that ended here (it moved to a new lineage) is joined afresh.
  const [generation, setGeneration] = useState(0);
  const joined = useRef<{ wake: () => void } | null>(null);
  useEffect(() => {
    if (wake) joined.current?.wake();
  }, [wake]);
  useEffect(() => {
    if (!enabled) return;
    // Left while the tab is hidden (REVIEW5 N5).
    return whileVisible(() =>
      readLive(quizId, setLive, () => setGeneration((value) => value + 1), {
        inside,
        joined,
        shown: () => shownOrders(shown.current),
      })
    );
  }, [quizId, enabled, inside, generation]);
  // Only the API has the private generator and the run's selected values.
  if (!live) return stored;
  const selected = new Map(
    stored.filter((q) => q.calculated).map((q) => [q.id, q])
  );
  return selected.size ? live.map((q) => selected.get(q.id) ?? q) : live;
}

/** Joins the quiz's content room on a read channel (never its keys; REVIEW5
 * N2), inside its note's seat when embedded, and hands every state of its
 * questions to `onQuestions`; returns the leave. `joined` holds the room
 * while it is open. */
export function readLive(
  quizId: string,
  onQuestions: (questions: LearnerQuestion[]) => void,
  onReplace: () => void,
  {
    inside,
    joined,
    shown,
  }: {
    inside?: NoteSeat | null;
    joined?: { current: { wake: () => void } | null };
    /** The shuffled options' order showing now, kept by each read. */
    shown?: () => ShownOrders;
  } = {}
) {
  let cancelled = false;
  let close: (() => void) | undefined;
  void Promise.all([
    import('@/features/collaboration/itemRoom'),
    import('./liveQuiz'),
  ]).then(([{ openItemRoom }, { readLearnerQuestions }]) => {
    if (cancelled) return;
    // Shared with another copy of the quiz in the note (r6 S-2).
    const { close: leave, room } = openItemRoom(quizId, {
      inside,
      kind: 'quiz',
      onReplace,
      read: true,
    });
    if (joined) joined.current = room;
    const update = () => {
      if (room.getSnapshot().synced)
        onQuestions(
          readLearnerQuestions(room.doc, room.lists, {
            quizId,
            shown: shown?.(),
          })
        );
    };
    const unsubscribe = room.subscribe(update);
    room.doc.on('update', update);
    update();
    close = () => {
      if (joined?.current === room) joined.current = null;
      unsubscribe();
      room.doc.off('update', update);
      leave();
    };
  });
  return () => {
    cancelled = true;
    close?.();
  };
}

/** Each shuffled mcq part's shown order in learner questions. */
function shownOrders(questions: LearnerQuestion[]): ShownOrders {
  const orders = new Map<string, readonly number[]>();
  for (const question of questions)
    for (const part of question.parts)
      if (part.answer.type === 'mcq' && part.answer.order)
        orders.set(part.id, part.answer.order);
  return orders;
}
