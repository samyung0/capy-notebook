import { HttpResponse, http } from 'msw';
import type {
  HistoryRow,
  ItemAttempts,
  LearningSession,
  Material,
  PastReview,
  Practice,
  PracticeItem,
  PracticeReview,
  ReviewAnswer,
  ReviewItem,
  ReviewMode,
  ReviewReason,
  ReviewSessionRef,
  ReviewSuggestion,
  StudyQuestion,
  StudySummary,
  SummaryTopic,
} from '@/api/types';
import { parseFlashcardsBlock } from '@/features/materials/blocks';
import {
  type FlashcardsElement,
  flashcardsElementToCards,
} from '@/features/materials/document';
import type { Question } from '@/features/questions/types';
import type { Answers } from '@/features/quizzes/grade';
import { gradeQuestions, learnerView } from './answerKeys';
import * as db from './db';
import { mockWorkspaceMembers } from './workspaceMembers';

/* Study progress and review, per signed-in user (the mock has one). A
 * rating is remembered with its lapses; there is no FSRS here, so "least
 * retained" is most lapses, then oldest. */

type Rated = { lapses: number; at: number };

/** Practised quizzes and sets per workspace, as study_progress rows. */
const progress = new Map<string, Set<string>>();
const rated = new Map<string, Rated>(); // `${materialId}/${itemId}`

function items(wsId: string) {
  let map = progress.get(wsId);
  if (!map) {
    map = new Set();
    progress.set(wsId, map);
  }
  return map;
}

// Biology 101 opens with some history, as in the mocks.
for (const id of ['qz_1', 'qz_2', 'dk_1']) items('ws_bio').add(id);
for (const [card, lapses] of [
  ['c_4', 2],
  ['c_7', 1],
  ['c_1', 0],
] as const)
  rated.set(`dk_1/${card}`, { at: Date.now() - lapses * 3_600_000, lapses });
// Missed quiz questions, so a session and Quick review have questions to
// check too: a short answer, gaps, and true/false under a chart.
rated.set('qz_1/q4', { at: Date.now() - 7_200_000, lapses: 1 });
rated.set('qz_1/q15', { at: Date.now() - 5_400_000, lapses: 1 });
rated.set('qz_1/q12', { at: Date.now() - 3_600_000, lapses: 1 });
// Genetics practised once a week ago, so Practice suggests it as fading.
rated.set('qz_2/q7', { at: Date.now() - 7 * 86_400_000, lapses: 0 });
// A twice-missed ordering question from yesterday: Calculus has a review
// but no Quick review.
items('ws_calc').add('qz_3');
rated.set('qz_3/q29', { at: Date.now() - 86_400_000, lapses: 2 });

// The account suggestions use the same topics, questions and ratings as
// workspace Practice, so every suggestion can start a session.
for (const [workspaceId, materialId, days] of [
  ['ws_demo_spanish2', 'qz_spanish', 4],
  ['ws_chem', 'qz_chem', 3],
] as const) {
  items(workspaceId).add(materialId);
  for (const id of ['tf_0', 'tf_1', 'tf_2'])
    rated.set(`${materialId}/${id}`, {
      at: Date.now() - days * 86_400_000,
      lapses: 0,
    });
}

/** Adds a card's rating to its flashcard attempt, as the server does: cards
 * in first-rated order with every rating, scored by first ratings of Good or
 * Easy; only a workspace set records one. */
function recordCard(
  ref: { id: string; startedAt: string },
  setId: string,
  cardId: string,
  rating: number,
  at = new Date().toISOString()
) {
  const mt = db.materials.find((x) => x.id === setId);
  if (!mt?.workspaceId || mt.parentMaterialId) return;
  let attempt = db.attempts.find((a) => a.id === ref.id);
  if (!attempt) {
    attempt = {
      cards: [],
      correct: 0,
      id: ref.id,
      kind: 'flashcards',
      materialId: setId,
      pct: 0,
      quizName: mt.title,
      startedAt: ref.startedAt,
      takenAt: at,
      topics: [],
      total: 0,
      workspaceId: mt.workspaceId,
      workspaceName: mt.workspaceName ?? '',
    };
    db.attempts.unshift(attempt);
  }
  attempt.cards ??= [];
  const card = attempt.cards.find((c) => c.id === cardId);
  if (card) card.ratings.push(rating);
  else {
    const face = db.cardsFromMaterial(mt).find((c) => c.id === cardId);
    attempt.cards.push({
      back: face?.back ?? '',
      backFigure: face?.backFigure,
      front: face?.front ?? '',
      frontFigure: face?.frontFigure,
      id: cardId,
      image: face?.image,
      ratings: [rating],
    });
  }
  attempt.total = attempt.cards.length;
  attempt.correct = attempt.cards.filter((c) => c.ratings[0] >= 3).length;
  attempt.pct = Math.round((attempt.correct / attempt.total) * 100);
  attempt.takenAt = at;
}

// Cell organelles has three past attempts, the latest left before its end.
{
  const set = db.materials.find((x) => x.id === 'dk_1');
  const ids = set ? db.cardsFromMaterial(set).map((c) => c.id) : [];
  const runs: [number, number, number[]][] = [
    [6, 11, [3, 2, 4, 3, 1, 3]],
    [3, 9, [3, 3, 4, 2, 3, 4]],
    [1, 6, [4, 3, 1, 3]],
  ];
  for (const [ago, minutes, ratings] of runs) {
    const end = new Date(Date.now() - ago * 86_400_000).toISOString();
    const ref = {
      // Stable, so a result link survives a reload.
      id: `fa_dk_1_${ago}`,
      startedAt: new Date(Date.parse(end) - minutes * 60_000).toISOString(),
    };
    ratings.forEach((rating, i) => {
      if (ids[i]) recordCard(ref, 'dk_1', ids[i], rating, end);
    });
  }
}

// One finished and one resumable run in the Calculus topic.
for (const ago of [5, 3]) {
  const at = new Date(Date.now() - ago * 86_400_000).toISOString();
  const ref = {
    id: ago === 5 ? 'fa_integration' : 'at_open_cards',
    startedAt: new Date(Date.parse(at) - 180_000).toISOString(),
  };
  for (const [i, card] of cardsOf('dk_2').entries()) {
    recordCard(ref, 'dk_2', card.id, i === 0 ? 2 : 3, at);
    if (ago === 3) break;
  }
}

const daysAgo = (days: number) =>
  new Date(Date.now() - days * 86_400_000).toISOString();
/** Workspaces with history but no rated items in the mock. */
const SHOWCASE = [
  { iconId: 'waves-05', name: 'English Literature', workspaceId: 'ws_eng' },
  {
    iconId: 'waves-02',
    name: 'Physics 11',
    workspaceId: 'ws_phys',
  },
];

function cardsOf(materialId: string) {
  const mt = db.materials.find((x) => x.id === materialId);
  if (mt?.kind !== 'flashcards') return [];
  return typeof mt.content === 'string'
    ? parseFlashcardsBlock(mt.content).cards
    : flashcardsElementToCards(
        mt.content.value.find(
          (node) => node.type === 'flashcards'
        ) as FlashcardsElement
      );
}

/** Rated items of the quizzes and sets in progress, least retained first. */
function pool(wsId: string): ReviewItem[] {
  const out: (ReviewItem & { rank: Rated })[] = [];
  for (const id of items(wsId)) {
    const mt = db.materials.find((x) => x.id === id);
    if (!mt) continue;
    if (mt.kind === 'flashcards')
      for (const card of cardsOf(id)) {
        const rank = rated.get(`${id}/${card.id}`);
        if (rank)
          out.push({
            back: card.back,
            backFigure: card.backFigure,
            front: card.front,
            frontFigure: card.frontFigure,
            ...(card.image ? { image: card.image } : {}),
            itemId: card.id,
            kind: 'card',
            materialId: id,
            materialTitle: mt.title,
            rank,
          });
      }
    if (mt.kind === 'quiz')
      for (const question of db.quizFromMaterial(mt).questions) {
        const rank = rated.get(`${id}/${question.id}`);
        if (rank)
          out.push({
            itemId: question.id,
            kind: 'question',
            materialId: id,
            materialTitle: mt.title,
            // Questions come without their key; checking one returns it.
            question: learnerView(question),
            rank,
          });
      }
  }
  return out
    .sort((a, b) => b.rank.lapses - a.rank.lapses || a.rank.at - b.rank.at)
    .map(({ rank: _, ...item }) => item);
}

const QUICK_ANSWERS = ['mcq', 'boolean', 'short', 'gaps'];

/** The server ranks cards and single-part quick questions by suggestion
 * score among fading ones; the mock has no recall, so the most-missed items
 * lead, up to four. */
function quickReview(all: ReviewItem[]): ReviewItem[] {
  return all
    .filter(
      (it) =>
        (it.kind === 'card' ||
          (it.question?.parts.length === 1 &&
            !it.question.parts[0].group &&
            QUICK_ANSWERS.includes(it.question.parts[0].answer.type))) &&
        (rated.get(`${it.materialId}/${it.itemId}`)?.lapses ?? 0) > 0
    )
    .slice(0, 4);
}

function summary(wsId: string): StudySummary {
  const all = pool(wsId);
  const ws = db.workspaces.find((w) => w.id === wsId);
  return {
    quickReview: quickReview(all),
    recentAttempts: db.attempts
      .filter((a) => a.kind === 'quiz' && a.workspaceName === ws?.name)
      .slice(0, 5)
      .map(db.attemptSummary),
    reviewable: all.length,
    unfinished: unfinished().find(
      (u) => u.workspaceId === wsId && u.group === 'workspace'
    ),
  };
}

function workspaceOf(materialId: string) {
  return db.materials.find((x) => x.id === materialId)?.workspaceId ?? null;
}

/** Records a rating and starts the material's progress. */
function rate(materialId: string, itemId: string, missed: boolean) {
  const key = `${materialId}/${itemId}`;
  rated.set(key, {
    at: Date.now(),
    lapses: (rated.get(key)?.lapses ?? 0) + (missed ? 1 : 0),
  });
  const wsId = workspaceOf(materialId);
  if (wsId) items(wsId).add(materialId);
}

/* Review sessions: recorded with their first answer, finished once every
 * served item is answered. There is no scoring here: suggestions come from
 * lapses and the most recent practice date. */

type Answer =
  | { kind: 'card'; rating: number }
  | {
      kind: 'question';
      rating: number;
      correct: number;
      total: number;
      answers: Answers;
      graded: Question;
    };
type Session = {
  workspaceId: string;
  group: ReviewSessionRef['group'];
  topicId?: string;
  mode?: ReviewMode;
  items: { materialId: string; itemId: string; reason?: ReviewReason }[];
  answers: Map<string, Answer>;
  startedAt: number;
  lastAnswerAt: number;
  finishedAt?: number;
};
const sessions = new Map<string, Session>();

// Biology 101 has one session left halfway, so Continue review shows.
sessions.set('9b1e1c2a-6a6e-4d43-9a4c-3c1f0b3d7e01', {
  answers: new Map([['dk_1/c_4', { kind: 'card', rating: 1 }]]),
  group: 'workspace',
  items: ['c_4', 'c_7', 'c_1'].map((itemId) => ({
    itemId,
    materialId: 'dk_1',
  })),
  lastAnswerAt: Date.now() - 2 * 3_600_000,
  startedAt: Date.now() - 2 * 3_600_000 - 120_000,
  workspaceId: 'ws_bio',
});

function answer(
  ref: ReviewSessionRef,
  materialId: string,
  itemId: string,
  a: Answer
) {
  let session = sessions.get(ref.id);
  if (!session) {
    session = {
      answers: new Map(),
      group: ref.group,
      items: ref.items,
      lastAnswerAt: Date.now(),
      mode: ref.mode,
      startedAt: Date.now(),
      topicId: ref.topicId,
      workspaceId: ref.workspaceId,
    };
    sessions.set(ref.id, session);
  }
  session.answers.set(`${materialId}/${itemId}`, a);
  session.lastAnswerAt = Date.now();
  if (session.answers.size >= session.items.length)
    session.finishedAt ??= Date.now();
}

function topicOf(materialId: string) {
  return db.materials.find((x) => x.id === materialId)?.topicId ?? null;
}

// A question's own workspace topics take precedence over its file's.
function questionTopics(mt: Material, q: Question) {
  const ids = q.topicIds?.filter((id) =>
    db.topics.some((t) => t.id === id && t.workspaceId === mt.workspaceId)
  );
  return ids?.length ? ids : mt.topicId ? [mt.topicId] : [];
}

function inGroup(
  wsId: string,
  group: ReviewSuggestion['group'],
  topicId?: string
) {
  return pool(wsId).filter((it) => {
    if (group === 'workspace') return true;
    const mt = db.materials.find((m) => m.id === it.materialId);
    if (!mt) return false;
    const q =
      mt.kind === 'quiz'
        ? db.quizFromMaterial(mt).questions.find((q) => q.id === it.itemId)
        : undefined;
    const ids = q ? questionTopics(mt, q) : mt.topicId ? [mt.topicId] : [];
    return group === 'topic' ? !!topicId && ids.includes(topicId) : !ids.length;
  });
}

/** Why a session serves an item: never rated, missed, or fading. */
function reasonOf(it: { materialId: string; itemId: string }): ReviewReason {
  const rank = rated.get(`${it.materialId}/${it.itemId}`);
  if (!rank) return 'new';
  return rank.lapses > 0 ? 'missed' : 'fading';
}

/** The group's quizzes in reading order, top-level and untrashed. */
function workspaceQuizzes(wsId: string, sets = false) {
  const order = (id?: string | null) =>
    db.topics.find((t) => t.id === id)?.order ?? Number.MAX_SAFE_INTEGER;
  return db.materials
    .filter(
      (mt) =>
        mt.workspaceId === wsId &&
        (mt.kind === 'quiz' || (sets && mt.kind === 'flashcards')) &&
        !mt.parentMaterialId
    )
    .sort((a, b) => order(a.topicId) - order(b.topicId));
}

/** Questions of the group's quizzes never rated, for a manual session. */
function newQuestions(
  wsId: string,
  group: ReviewSuggestion['group'],
  topicId?: string
): ReviewItem[] {
  return workspaceQuizzes(wsId).flatMap((mt) =>
    db
      .quizFromMaterial(mt)
      .questions.filter((q) => {
        if (rated.has(`${mt.id}/${q.id}`)) return false;
        const ids = questionTopics(mt, q);
        return (
          group === 'workspace' ||
          (group === 'topic' ? !!topicId && ids.includes(topicId) : !ids.length)
        );
      })
      .map((question) => ({
        itemId: question.id,
        kind: 'question' as const,
        materialId: mt.id,
        materialTitle: mt.title,
        question: learnerView(question),
      }))
  );
}

/** A workspace's suggestions from its rated items, one per topic (only a
 * real topic is suggested, as the server): tricky when any was missed. */
function suggestionsOf(wsId: string): ReviewSuggestion[] {
  const groups = new Map<string, ReviewItem[]>();
  const topics = new Map(
    db.topics.filter((t) => t.workspaceId === wsId).map((t) => [t.id, t.name])
  );
  for (const it of pool(wsId)) {
    if (it.kind !== 'question') continue;
    const topicId = topicOf(it.materialId);
    if (topicId && topics.has(topicId))
      groups.set(topicId, [...(groups.get(topicId) ?? []), it]);
  }
  const ws = db.workspaces.find((w) => w.id === wsId);
  return [...groups]
    .map(([topicId, list]): ReviewSuggestion => {
      const ranks = list.map(
        (it) =>
          rated.get(`${it.materialId}/${it.itemId}`) ?? { at: 0, lapses: 0 }
      );
      const missed = ranks.filter((r) => r.lapses > 0).length;
      const latest = Math.max(...ranks.map((r) => r.at));
      return {
        evidence: {
          forgotten: Math.ceil(list.length / 2),
          lastPractisedAt: new Date(latest).toISOString(),
          missed,
          repeated: ranks.filter((r) => r.lapses > 1).length,
          young: list.length,
        },
        group: 'topic',
        iconId: ws?.iconId ?? '',
        items: list.length,
        mode: missed
          ? 'tricky'
          : Date.now() - latest < 4 * 86_400_000
            ? 'learned'
            : 'fading',
        topicId,
        topicName: topics.get(topicId),
        workspaceId: wsId,
        workspaceName: ws?.name ?? wsId,
      };
    })
    .sort((a, b) => b.items - a.items)
    .slice(0, 3);
}

/** Sessions left before their end, newest answer first. */
function unfinished() {
  return [...sessions]
    .filter(([, s]) => !s.finishedAt && s.answers.size > 0)
    .sort(([, a], [, b]) => b.lastAnswerAt - a.lastAnswerAt)
    .map(([id, s]) => {
      const ws = db.workspaces.find((w) => w.id === s.workspaceId);
      return {
        answered: s.answers.size,
        group: s.group,
        iconId: ws?.iconId ?? '',
        id,
        lastAnswerAt: new Date(s.lastAnswerAt).toISOString(),
        topicName: db.topics.find((ch) => ch.id === s.topicId)?.name,
        total: s.items.length,
        workspaceId: s.workspaceId,
        workspaceName: ws?.name ?? s.workspaceId,
      };
    });
}

/** A top-level quiz or flashcard set, what a manual review draws from. */
const isQuiz = (id: string) =>
  db.materials.some(
    (mt) =>
      mt.id === id &&
      !mt.parentMaterialId &&
      (mt.kind === 'quiz' || mt.kind === 'flashcards')
  );

/** Learning's Overview: the same order as the server, from the mock's state
 * and the showcase rows. */
/** A class the user owns or edits: as the server's learningScope, Overview
 * lists it under Your classes only, never its progress or suggestions. */
function teaching(wsId: string) {
  const ws = db.workspaces.find((w) => w.id === wsId);
  return ws?.kind === 'class' && (ws.role === 'owner' || ws.role === 'editor');
}

function learningOverview() {
  const recent = new Map<string, LearningSession[]>();
  for (const { at, kind, workspaceId } of studyHistory(
    new URLSearchParams({ limit: '1000' })
  ).items) {
    if (!workspaceId || Date.now() - Date.parse(at) > 8 * 86_400_000) continue;
    const list = recent.get(workspaceId) ?? [];
    list.push({ at, kind });
    recent.set(workspaceId, list);
  }
  const activity = (workspaceId: string) => {
    const ws = db.workspaces.find((w) => w.id === workspaceId);
    return {
      coverColor: ws?.cover?.color,
      isClass: ws?.kind === 'class',
      recentSessions: recent.get(workspaceId),
    };
  };
  const real = [...progress.keys()].filter(
    (wsId) => items(wsId).size > 0 && !teaching(wsId)
  );
  const started = db.workspaces.flatMap((ws) => {
    if (teaching(ws.id)) return [];
    const quiz = db.materials.find(
      (mt) =>
        mt.workspaceId === ws.id &&
        isQuiz(mt.id) &&
        !progress.get(ws.id)?.has(mt.id)
    );
    return quiz
      ? [
          {
            answered: 0,
            iconId: ws.iconId,
            iconImageUrl: ws.iconImageUrl,
            kind: 'start' as const,
            materialId: quiz.id,
            materialKind: quiz.kind as 'quiz' | 'flashcards',
            title: quiz.title,
            total: 10,
            workspaceId: ws.id,
            workspaceName: ws.name,
          },
        ]
      : [];
  });
  const suggested = real
    .flatMap((id) => suggestionsOf(id))
    .map((suggestion) => ({
      answered: 0,
      iconId: suggestion.iconId,
      iconImageUrl: db.workspaces.find((w) => w.id === suggestion.workspaceId)
        ?.iconImageUrl,
      kind: 'review' as const,
      suggestion,
      total: 0,
      workspaceId: suggestion.workspaceId,
      workspaceName: suggestion.workspaceName,
    }));
  return {
    next: [...started.slice(0, 3), ...suggested].slice(0, 4),
    teaches: db.workspaces
      .filter((ws) => teaching(ws.id))
      .map((ws) => ({
        iconId: ws.iconId,
        iconImageUrl: ws.iconImageUrl,
        members: mockWorkspaceMembers.filter(
          (m) => m.workspaceId === ws.id && m.role === 'viewer'
        ).length,
        name: ws.name,
        workspaceId: ws.id,
      })),
    workspaces: [
      ...real.map((wsId) => {
        const ws = db.workspaces.find((w) => w.id === wsId);
        return {
          iconId: ws?.iconId ?? '',
          iconImageUrl: ws?.iconImageUrl,
          items: Math.max(pool(wsId).length, 12),
          labels: studyTopics(wsId)
            .reduce<{ count: number; label: TopicLabel }[]>((all, t) => {
              const hit = all.find((l) => l.label === t.label);
              if (hit) hit.count++;
              else all.push({ count: 1, label: t.label });
              return all;
            }, [])
            // In the server's order (learning_overview.go).
            .sort(
              (a, b) =>
                LABEL_ORDER.indexOf(a.label) - LABEL_ORDER.indexOf(b.label)
            ),
          ...activity(wsId),
          lastPractisedAt: recent.get(wsId)?.[0].at ?? daysAgo(1),
          name: ws?.name ?? wsId,
          tried: pool(wsId).length,
          workspaceId: wsId,
        };
      }),
      ...SHOWCASE.filter(
        (ws) => !real.includes(ws.workspaceId) && !teaching(ws.workspaceId)
      )
        .slice(0, 3)
        .map((ws, i) => ({
          iconId: ws.iconId,
          items: 40 + i * 25,
          labels: [
            { count: 2, label: 'needs_practice' as const },
            { count: 3 - i, label: 'familiar' as const },
            { count: 1, label: 'proficient' as const },
          ],
          ...activity(ws.workspaceId),
          lastPractisedAt:
            recent.get(ws.workspaceId)?.[0].at ?? daysAgo(2 + i * 5),
          name: ws.name,
          tried: 22 + i * 9,
          workspaceId: ws.workspaceId,
        })),
    ],
  };
}

type TopicLabel = SummaryTopic['label'];
const LABEL_ORDER: TopicLabel[] = [
  'needs_practice',
  'attempted',
  'familiar',
  'proficient',
  'mastered',
  'not_started',
];

/** Study → Summary's rows: a fixed spread over the workspace's topics. */
function studyTopics(wsId: string): SummaryTopic[] {
  const spread: Pick<
    SummaryTopic,
    'asked' | 'label' | 'partial' | 'right' | 'unattempted' | 'wrong'
  >[] = [
    {
      asked: 10,
      label: 'proficient',
      partial: 0,
      right: 9,
      unattempted: 2,
      wrong: 1,
    },
    {
      asked: 8,
      label: 'familiar',
      partial: 1,
      right: 5,
      unattempted: 4,
      wrong: 2,
    },
    {
      asked: 4,
      label: 'needs_practice',
      partial: 0,
      right: 1,
      unattempted: 8,
      wrong: 3,
    },
    {
      asked: 2,
      label: 'attempted',
      partial: 0,
      right: 1,
      unattempted: 6,
      wrong: 1,
    },
  ];
  const quizTopics = db.topics.filter((t) => t.workspaceId === wsId);
  return quizTopics.map((t, i) => ({
    group: 'topic' as const,
    name: t.name,
    topicId: t.id,
    ...(spread[i] ?? {
      asked: 0,
      label: 'not_started' as const,
      partial: 0,
      right: 0,
      unattempted: 10,
      wrong: 0,
    }),
  }));
}

/** Each question's latest result for the topic questions pages, seeded in a
 * spread across the workspace and moved by a check. */
const questionChecks = new Map<
  string,
  Pick<StudyQuestion, 'at' | 'misses' | 'result'>
>();
const SEEDED: StudyQuestion['result'][] = [
  'wrong',
  'right',
  'unattempted',
  'partial',
];

function checkOf(key: string, i: number) {
  const seen = questionChecks.get(key);
  if (seen) return seen;
  const result = SEEDED[i % SEEDED.length];
  if (result === 'unattempted') return { misses: 0, result };
  return {
    at: daysAgo(1 + (i % 5)),
    misses: result === 'right' ? 0 : 1 + (i % 2),
    result,
  };
}

const promptOf = (q: Question) =>
  [...q.stem, ...q.parts.flatMap((p) => p.blocks)]
    .map((b) => (b.type === 'text' ? b.text.trim() : ''))
    .find(Boolean) ?? '';

/** GET …/study/questions: a topic's questions (`topic`, `others`) or
 * Frequently wrong's, with content to practise. A member's read for staff is
 * members.ts's. */
function studyQuestions(
  wsId: string,
  list: string,
  topicId: string | null
): StudyQuestion[] | null {
  const topics = db.topics.filter((t) => t.workspaceId === wsId);
  if (list === 'topic' && !topics.some((t) => t.id === topicId)) return null;
  const out: StudyQuestion[] = [];
  let i = 0;
  for (const mt of db.materials) {
    if (mt.workspaceId !== wsId || mt.kind !== 'quiz') continue;
    for (const [index, question] of db
      .quizFromMaterial(mt)
      .questions.entries()) {
      const key = `${mt.id}/${question.id}`;
      const check = checkOf(key, i++);
      const ids = questionTopics(mt, question);
      const topic = topics.find(
        (t) => t.id === (list === 'topic' ? topicId : ids[0])
      );
      if (list === 'topic' && (!topicId || !ids.includes(topicId))) continue;
      if (list === 'others' && topic) continue;
      if (
        list === 'wrong' &&
        (check.result === 'right' || check.result === 'unattempted')
      )
        continue;
      out.push({
        ...check,
        group: topic ? 'topic' : 'others',
        materialId: mt.id,
        materialTitle: mt.title,
        number: index + 1,
        question: learnerView(question),
        questionId: question.id,
        text: promptOf(question),
        topicId: topic?.id,
        topicName: topic?.name,
      });
    }
  }
  if (list === 'wrong') out.sort((a, b) => b.misses - a.misses);
  return out;
}

function questionsResponse(
  params: Record<string, string | readonly string[] | undefined>,
  request: Request
) {
  const search = new URL(request.url).searchParams;
  const list = studyQuestions(
    String(params.id),
    search.get('list') ?? '',
    search.get('topicId')
  );
  return list
    ? HttpResponse.json({ questions: list })
    : new HttpResponse(null, { status: 404 });
}

const SHOWCASE_PAST: PastReview[] = [
  ...[1, 3, 3, 6].map(
    (days, i): PastReview => ({
      answered: 6,
      finishedAt: daysAgo(days),
      group: 'topic',
      iconId: 'waves-02',
      id: `physics_week_${i}`,
      lastAnswerAt: daysAgo(days),
      mode: 'learned',
      quiz: { correct: 5, total: 6 },
      startedAt: new Date(Date.parse(daysAgo(days)) - 300_000).toISOString(),
      topicName: ['Forces', 'Momentum', 'Energy', 'Waves'][i],
      total: 6,
      workspaceId: 'ws_phys',
      workspaceName: 'Physics 11',
    })
  ),
  {
    answered: 18,
    cards: { correct: 6, total: 7 },
    finishedAt: daysAgo(1),
    group: 'topic',
    iconId: 'waves-04',
    id: 'past_1',
    lastAnswerAt: daysAgo(1),
    mode: 'tricky',
    quiz: { correct: 7.5, total: 11 },
    startedAt: new Date(Date.now() - 86_400_000 - 660_000).toISOString(),
    topicName: 'Membranes & transport',
    total: 18,
    workspaceId: 'ws_bio',
    workspaceName: 'Biology 101',
  },
  {
    answered: 9,
    finishedAt: daysAgo(2),
    group: 'topic',
    iconId: 'waves-05',
    id: 'past_2',
    lastAnswerAt: daysAgo(2),
    mode: 'learned',
    quiz: { correct: 6, total: 9 },
    startedAt: new Date(Date.now() - 2 * 86_400_000 - 360_000).toISOString(),
    topicId: 'ch_c1',
    topicName: 'Techniques of integration',
    total: 9,
    workspaceId: 'ws_calc',
    workspaceName: 'Calculus II',
  },
  {
    answered: 5,
    cards: { correct: 3, total: 5 },
    finishedAt: daysAgo(3),
    group: 'others',
    iconId: 'waves-04',
    id: 'past_3',
    lastAnswerAt: daysAgo(3),
    mode: 'tricky',
    startedAt: new Date(Date.now() - 3 * 86_400_000 - 180_000).toISOString(),
    total: 11,
    workspaceId: 'ws_chem',
    workspaceName: 'Organic Chemistry',
  },
  {
    answered: 40,
    cards: { correct: 31, total: 40 },
    finishedAt: daysAgo(4),
    group: 'workspace',
    iconId: 'waves-07',
    id: 'past_4',
    lastAnswerAt: daysAgo(4),
    mode: 'fading',
    startedAt: new Date(Date.now() - 4 * 86_400_000 - 840_000).toISOString(),
    total: 40,
    workspaceId: 'ws_demo_spanish2',
    workspaceName: 'Spanish A2',
  },
];

/** The server's past review orders (review_sessions.go). */
/** Answered items in answer order, with their records; `current` finds an
 * item as its material holds it now. */
function answeredItems(
  session: Session,
  current: (materialId: string, itemId: string) => ReviewItem | undefined
) {
  const reasons = new Map(
    session.items.map((it) => [`${it.materialId}/${it.itemId}`, it.reason])
  );
  return [...session.answers].flatMap(([key, a]): ReviewAnswer[] => {
    const [materialId, itemId] = key.split('/');
    const found = current(materialId, itemId);
    if (!found) return [];
    // The learner view's question gives way to the graded one.
    const { question: _learner, ...rest } = found;
    const item = { ...rest, reason: reasons.get(key) };
    return a.kind === 'card'
      ? [{ ...item, rating: a.rating }]
      : [
          {
            ...item,
            answers: a.answers,
            correct: a.correct,
            question: a.graded,
            rating: a.rating,
            total: a.total,
          },
        ];
  });
}

/** The showcase Biology 101 review: graded questions from the seeded quiz
 * attempt between cards of Cell organelles. */
function showcaseResultItems(): ReviewAnswer[] {
  const attempt = db.attempts.find((a) => a.id === 'at_1');
  const questions = [1, 2, 5, 7, 10].flatMap(
    (i) => attempt?.questions?.[i] ?? []
  );
  // The second card's front and back run near their caps (120 and 1,000
  // characters), to see how a result tile holds them.
  const near = (sentence: string, cap: number) =>
    sentence
      .repeat(Math.ceil(cap / sentence.length))
      .slice(0, cap - 2)
      .trim();
  const cards = cardsOf('dk_1')
    .slice(0, 5)
    .map((card, i) =>
      i === 1
        ? {
            ...card,
            back: near(
              'The nucleus holds the DNA, controls gene expression and ships mRNA out through its pores. ',
              1000
            ),
            front: near(
              'Explain, with reference to the nuclear envelope, nucleolus and chromatin, how the nucleus controls the activities of a eukaryotic cell. ',
              120
            ),
          }
        : card
    );
  const RATINGS = [3, 1, 4, 2, 3];
  return questions.flatMap((question, i): ReviewAnswer[] => {
    const marks = question.parts.reduce((n, p) => n + p.marks, 0);
    const awarded = question.parts.reduce((n, p) => n + (p.awarded ?? 0), 0);
    const card = cards[i];
    return [
      {
        answers: attempt?.answers,
        correct: awarded,
        itemId: question.id,
        kind: 'question',
        materialId: 'qz_1',
        materialTitle: 'Cell biology basics',
        question,
        rating: awarded / marks < 0.5 ? 1 : awarded / marks < 0.7 ? 2 : 3,
        total: marks,
      },
      ...(card
        ? [
            {
              back: card.back,
              backFigure: card.backFigure,
              front: card.front,
              frontFigure: card.frontFigure,
              itemId: card.id,
              kind: 'card' as const,
              materialId: 'dk_1',
              materialTitle: 'Cell organelles',
              rating: RATINGS[i],
            },
          ]
        : []),
    ];
  });
}

function pastRow(id: string, s: Session): PastReview {
  const ws = db.workspaces.find((w) => w.id === s.workspaceId);
  const answers = [...s.answers.values()];
  const quiz = answers.filter((a) => a.kind === 'question');
  const cards = answers.filter((a) => a.kind === 'card');
  return {
    answered: answers.length,
    cards: cards.length
      ? {
          correct: cards.filter((a) => a.rating >= 3).length,
          total: cards.length,
        }
      : undefined,
    finishedAt: s.finishedAt ? new Date(s.finishedAt).toISOString() : undefined,
    group: s.group,
    iconId: ws?.iconId ?? '',
    id,
    lastAnswerAt: new Date(s.lastAnswerAt).toISOString(),
    mode: s.mode,
    quiz: quiz.length
      ? {
          correct: quiz.reduce((n, a) => n + a.correct, 0),
          total: quiz.reduce((n, a) => n + a.total, 0),
        }
      : undefined,
    startedAt: new Date(s.startedAt).toISOString(),
    topicId: s.topicId,
    topicName: db.topics.find((ch) => ch.id === s.topicId)?.name,
    total: s.items.length,
    workspaceId: s.workspaceId,
    workspaceName: ws?.name ?? s.workspaceId,
  };
}

function outcomes(attempt: db.SeedAttempt) {
  if (attempt.kind === 'flashcards')
    return attempt.cards?.map((card) =>
      card.ratings[0] >= 3 ? 'right' : 'wrong'
    );
  return attempt.questions?.map((q) => {
    const marks = q.parts.reduce((n, p) => n + p.marks, 0);
    const earned = q.parts.reduce((n, p) => n + (p.awarded ?? 0), 0);
    if (!marks) return 'unattempted';
    if (earned >= marks) return 'right';
    return earned > 0 ? 'partial' : 'wrong';
  });
}

/** Learning → History as the server lists it: every recorded session (an
 * unfinished one open to go on) and every quiz and set attempt. */
function studyHistory(params: URLSearchParams) {
  const revisions = [
    ...[...sessions].map(([id, s]) => pastRow(id, s)),
    ...SHOWCASE_PAST,
  ].map(
    (r): HistoryRow => ({
      answered: r.answered,
      at: r.lastAnswerAt,
      correct: (r.quiz?.correct ?? 0) + (r.cards?.correct ?? 0),
      group: r.group,
      iconId: r.iconId,
      id: r.id,
      items: r.total,
      kind: 'revision',
      materialId: null,
      name: '',
      status: r.finishedAt
        ? r.answered < r.total
          ? 'partial'
          : 'done'
        : 'open',
      topicId: r.topicId,
      topics: r.group === 'topic' && r.topicName ? [r.topicName] : [],
      total: (r.quiz?.total ?? 0) + (r.cards?.total ?? 0),
      workspaceId: r.workspaceId,
      workspaceName: r.workspaceName,
    })
  );
  const material = params.get('materialId');
  const attempts = db.attempts.map((raw): HistoryRow => {
    const a = db.attemptSummary(raw);
    const mt = db.materials.find((m) => m.id === a.materialId);
    const items =
      mt?.kind === 'quiz'
        ? db.quizFromMaterial(mt).questions.length
        : mt?.kind === 'flashcards'
          ? cardsOf(mt.id).length
          : 0;
    const answered = raw.questions?.length ?? raw.cards?.length ?? 0;
    const newer = db.attempts.some(
      (other) => other.materialId === a.materialId && other.takenAt > a.takenAt
    );
    return {
      answered,
      at: a.takenAt,
      correct: a.correct,
      iconId: a.iconId ?? '',
      id: a.id,
      items,
      kind: a.kind,
      materialId: a.materialId,
      name: a.quizName,
      outcomes: material ? outcomes(raw) : undefined,
      status: answered >= items ? 'done' : newer ? 'partial' : 'open',
      topics: a.topics,
      total: a.total,
      workspaceId: a.workspaceId,
      workspaceName: a.workspaceName,
    };
  });
  const workspaces = params.get('workspaceId')?.split(',') ?? [];
  const kinds = params.get('kind')?.split(',') ?? [];
  const statuses = params.get('status')?.split(',') ?? [];
  const sort = params.get('sort');
  const key = (r: HistoryRow) =>
    sort === 'score'
      ? r.total
        ? r.correct / r.total
        : null
      : sort === 'workspace'
        ? r.workspaceName.toLowerCase()
        : sort === 'name'
          ? r.name.toLowerCase() || null
          : sort === 'topic'
            ? (r.topics[0]?.toLowerCase() ?? null)
            : r.at;
  const list = [...revisions, ...attempts]
    .filter(
      (r) =>
        (!material || r.materialId === material) &&
        (!workspaces.length ||
          (r.workspaceId !== null && workspaces.includes(r.workspaceId))) &&
        (!kinds.length || kinds.includes(r.kind)) &&
        (!statuses.length || statuses.includes(r.status))
    )
    .sort((a, b) => {
      const ka = key(a);
      const kb = key(b);
      // Rows without a value stay last either way, as on the server.
      if (ka === null || kb === null)
        return ka === kb ? 0 : ka === null ? 1 : -1;
      const cmp = ka < kb ? -1 : ka > kb ? 1 : 0;
      return params.get('dir') === 'asc' ? cmp : -cmp;
    });
  const offset = Number(params.get('offset') ?? 0);
  const limit = Number(params.get('limit') ?? 30);
  // A row naming its workspace's icon carries its custom one, as signed.
  const withIcon = (r: HistoryRow): HistoryRow => {
    const ws = r.iconId
      ? db.workspaces.find((w) => w.id === r.workspaceId)
      : undefined;
    return ws?.iconImageUrl ? { ...r, iconImageUrl: ws.iconImageUrl } : r;
  };
  return {
    items: list.slice(offset, offset + limit).map(withIcon),
    more: list.length > offset + limit,
  };
}

/** Removed from Continue, as `kind/id`. */
const hiddenContinue = new Set<string>();
const WEEK = 7 * 24 * 60 * 60 * 1000;

/** Study's Continue, as the server's ContinueRows: the newest six (three
 * shown, three spares) that can go on, left within the week and not removed. */
function continueRows(workspaceId: string | null) {
  const params = new URLSearchParams({ limit: '1000' });
  if (workspaceId) params.set('workspaceId', workspaceId);
  return studyHistory(params)
    .items.filter(
      (r) =>
        r.status === 'open' &&
        !hiddenContinue.has(`${r.kind}/${r.id}`) &&
        Date.now() - Date.parse(r.at) < WEEK &&
        !(r.workspaceId && teaching(r.workspaceId))
    )
    .slice(0, 6);
}

// Biology 101's Membranes & transport was reviewed once (Practice's "Only
// you" row): two of three questions right.
{
  const quiz = db.materials.find((x) => x.id === 'qz_1');
  const questions = quiz ? db.quizFromMaterial(quiz).questions : [];
  const picked = ['q4', 'q12', 'q15'].flatMap(
    (id) => questions.find((q) => q.id === id) ?? []
  );
  const at = Date.now() - 2 * 86_400_000;
  sessions.set('5f0c2a41-7c3e-4c55-9d2b-1e8a9c4b6d02', {
    answers: new Map(
      picked.map((question, i): [string, Answer] => {
        const graded = gradeQuestions([question], {});
        return [
          `qz_1/${question.id}`,
          {
            answers: {},
            correct: i === 1 ? 0 : graded.max,
            graded: graded.questions[0],
            kind: 'question',
            rating: i === 1 ? 1 : 3,
            total: graded.max,
          },
        ];
      })
    ),
    finishedAt: at,
    group: 'topic',
    items: picked.map((question, i) => ({
      itemId: question.id,
      materialId: 'qz_1',
      reason: i === 2 ? 'new' : 'missed',
    })),
    lastAnswerAt: at,
    startedAt: at - 6 * 60_000,
    topicId: 'ch_2',
    workspaceId: 'ws_bio',
  });
}

/** What a quiz or set covers, as the server's `covers`: its topic, then the
 * workspace's other topics its questions name as their own, in topic order. */
function covers(mt: Material, kind: 'quiz' | 'flashcards'): string[] {
  const named = new Set(
    kind === 'quiz'
      ? db.quizFromMaterial(mt).questions.flatMap((q) => q.topicIds ?? [])
      : []
  );
  const others = db.topics
    .filter(
      (t) =>
        t.workspaceId === mt.workspaceId &&
        t.id !== mt.topicId &&
        named.has(t.id)
    )
    .sort((a, b) => a.order - b.order)
    .map((t) => t.id);
  return mt.topicId ? [mt.topicId, ...others] : others;
}

/** Practice as the server reads it: this workspace's suggestions over its
 * questions, every quiz and set in reading order with the best attempt (a
 * set's runs through every card only), the
 * caller's topic reviews; staff also get member counts (the mock's are
 * fixed: six members, a group average once five tried). */
export function practiceBody(wsId: string, staff: boolean): Practice {
  const suggestions = suggestionsOf(wsId);
  const TRIED = [5, 2, 6, 0];
  const AVERAGE = [0.74, 0, 0.81, 0];
  // A graded quiz's own quiz is nobody's practice (migration 0174).
  const practised = workspaceQuizzes(wsId, true).filter(
    (mt) => !mt.assignmentId
  );
  const practiceItems = practised.map((mt, i): PracticeItem => {
    const kind = mt.kind === 'flashcards' ? 'flashcards' : 'quiz';
    const size =
      kind === 'quiz'
        ? db.quizFromMaterial(mt).questions.length
        : cardsOf(mt.id).length;
    const best = db.attempts
      .filter(
        (a) =>
          a.materialId === mt.id &&
          a.kind === kind &&
          a.total > 0 &&
          (kind === 'quiz' || a.total >= size)
      )
      .sort((a, b) => b.correct / b.total - a.correct / a.total)[0];
    const tried = TRIED[i % TRIED.length];
    return {
      best: best ? { correct: best.correct, total: best.total } : undefined,
      covers: covers(mt, kind),
      id: mt.id,
      kind,
      size,
      title: mt.title,
      topicId: mt.topicId ?? undefined,
      ...(staff
        ? {
            average: tried >= 5 ? AVERAGE[i % AVERAGE.length] : undefined,
            triedBy: tried,
          }
        : {}),
    };
  });
  const reviews = new Map<string, PracticeReview>();
  for (const [, session] of [...sessions].sort(
    (a, b) => b[1].lastAnswerAt - a[1].lastAnswerAt
  )) {
    if (session.workspaceId !== wsId) continue;
    if (session.group !== 'topic' && session.group !== 'others') continue;
    const marks = [...session.answers.values()].flatMap((a) =>
      a.kind === 'question' ? [a] : []
    );
    if (!marks.length) continue;
    const best = {
      correct: marks.reduce((n, a) => n + a.correct, 0),
      total: marks.reduce((n, a) => n + a.total, 0),
    };
    const key = `${session.group}:${session.topicId ?? ''}`;
    const seen = reviews.get(key);
    if (!seen)
      reviews.set(key, {
        best,
        group: session.group,
        lastAt: new Date(session.lastAnswerAt).toISOString(),
        questions: session.items.length,
        topicId: session.topicId,
      });
    else if (best.correct / best.total > seen.best.correct / seen.best.total)
      seen.best = best;
  }
  return {
    items: practiceItems,
    reviews: [...reviews.values()],
    suggestions: items(wsId).size > 0 ? suggestions : [],
    ...(staff ? { members: 6 } : {}),
  };
}

export const studyHandlers = [
  http.get('/api/workspaces/:id/study', ({ params }) =>
    HttpResponse.json(summary(String(params.id)))
  ),
  http.post('/api/workspaces/:id/study/reset', ({ params }) => {
    const wsId = String(params.id);
    progress.delete(wsId);
    for (const key of [...rated.keys()])
      if (workspaceOf(key.split('/')[0]) === wsId) rated.delete(key);
    return new HttpResponse(null, { status: 204 });
  }),
  http.get(
    '/api/workspaces/:id/study/question-count',
    ({ params, request }) => {
      const url = new URL(request.url);
      const group = (url.searchParams.get('group') ??
        'workspace') as ReviewSessionRef['group'];
      const topicId = url.searchParams.get('topicId') ?? undefined;
      const wsId = String(params.id);
      return HttpResponse.json({
        total:
          inGroup(wsId, group, topicId).filter((it) => it.kind === 'question')
            .length + newQuestions(wsId, group, topicId).length,
      });
    }
  ),
  http.get('/api/workspaces/:id/review', ({ params, request }) => {
    const url = new URL(request.url);
    const group = (url.searchParams.get('group') ??
      'workspace') as ReviewSessionRef['group'];
    const topicId = url.searchParams.get('topicId') ?? undefined;
    const mode = (url.searchParams.get('mode') ?? undefined) as
      | ReviewMode
      | undefined;
    // Like WorkspaceReview, top up a suggestion to the requested size
    // with unseen questions from its topic.
    const count = Number(url.searchParams.get('count')) || 0;
    const questionsOnly = url.searchParams.get('items') === 'quiz';
    let practised = inGroup(String(params.id), group, topicId);
    if (questionsOnly)
      practised = practised.filter((it) => it.kind === 'question');
    const fresh =
      questionsOnly && (!mode || count > 0)
        ? newQuestions(String(params.id), group, topicId)
        : [];
    const order = url.searchParams.get('order');
    const mixed: ReviewItem[] =
      order === 'unattempted'
        ? [...fresh, ...practised]
        : order === 'incorrect' || mode
          ? [...practised, ...fresh]
          : [];
    if (!order && !mode)
      for (let i = 0; i < Math.max(practised.length, fresh.length); i++)
        mixed.push(...[practised[i], fresh[i]].filter((it) => !!it));
    const list = mixed
      .slice(0, count || (questionsOnly ? 10 : 20))
      .map((it) => ({ ...it, reason: reasonOf(it) }));
    return HttpResponse.json({
      answered: 0,
      done: [],
      evidence: mode
        ? suggestionsOf(String(params.id)).find((sg) => sg.topicId === topicId)
            ?.evidence
        : undefined,
      group,
      items: list,
      mode,
      topicId,
      total: list.length,
    });
  }),
  http.get('/api/learning/overview', () =>
    HttpResponse.json(learningOverview())
  ),
  http.get('/api/workspaces/:id/study/questions', ({ params, request }) =>
    questionsResponse(params, request)
  ),
  http.get('/api/workspaces/:id/study/topics', ({ params }) =>
    HttpResponse.json({ topics: studyTopics(String(params.id)) })
  ),
  http.get('/api/learning/continue', ({ request }) =>
    HttpResponse.json({
      items: continueRows(new URL(request.url).searchParams.get('workspaceId')),
    })
  ),
  http.delete('/api/learning/continue/:kind/:id', ({ params }) => {
    hiddenContinue.add(`${params.kind}/${params.id}`);
    return new HttpResponse(null, { status: 204 });
  }),
  http.get('/api/learning/history', ({ request }) =>
    HttpResponse.json(studyHistory(new URL(request.url).searchParams))
  ),
  http.get('/api/review/sessions/:id', ({ params }) => {
    const session = sessions.get(String(params.id));
    if (!session) return new HttpResponse(null, { status: 404 });
    const left = session.items.filter(
      (it) => !session.answers.has(`${it.materialId}/${it.itemId}`)
    );
    const all = pool(session.workspaceId);
    const current = (materialId: string, itemId: string) =>
      all.find((p) => p.materialId === materialId && p.itemId === itemId);
    const done = answeredItems(session, current);
    return HttpResponse.json({
      answered: session.answers.size,
      done,
      group: session.group,
      items: left.flatMap((it) => {
        const found = current(it.materialId, it.itemId);
        return found ? [{ ...found, reason: it.reason }] : [];
      }),
      mode: session.mode,
      topicId: session.topicId,
      total: session.items.length,
    });
  }),
  http.get('/api/review/sessions/:id/result', ({ params }) => {
    const id = String(params.id);
    const session = sessions.get(id);
    if (session) {
      const all = pool(session.workspaceId);
      const items = answeredItems(session, (materialId, itemId) =>
        all.find((p) => p.materialId === materialId && p.itemId === itemId)
      );
      return HttpResponse.json({
        better: items.filter((it) => it.rating >= 3).length > 0 ? 1 : 0,
        items,
        session: pastRow(id, session),
      });
    }
    const row = SHOWCASE_PAST.find((r) => r.id === id);
    if (!row) return new HttpResponse(null, { status: 404 });
    return HttpResponse.json({
      better: 3,
      items: showcaseResultItems(),
      session: row,
    });
  }),
  http.post('/api/review/sessions/:id/finish', ({ params }) => {
    const session = sessions.get(String(params.id));
    if (!session) return new HttpResponse(null, { status: 404 });
    session.finishedAt ??= Date.now();
    return new HttpResponse(null, { status: 204 });
  }),
  http.get('/api/workspaces/:id/practice', ({ params }) => {
    const wsId = String(params.id);
    const ws = db.workspaces.find((w) => w.id === wsId);
    return HttpResponse.json(
      practiceBody(
        wsId,
        ws?.kind === 'class' && (ws.role === 'owner' || ws.role === 'editor')
      )
    );
  }),
  http.get('/api/workspaces/:id/study/attempts', ({ params }) => {
    const items: ItemAttempts[] = db.materials
      .filter(
        (mt) =>
          mt.workspaceId === params.id &&
          !mt.parentMaterialId &&
          (mt.kind === 'quiz' || mt.kind === 'flashcards')
      )
      .map((mt) => {
        const mine = db.attempts
          .filter((at) => at.materialId === mt.id)
          .sort((a, b) => b.takenAt.localeCompare(a.takenAt));
        return {
          count: mine.length,
          materialId: mt.id,
          recent: mine.slice(0, 3).map((raw) => ({
            ...db.attemptSummary(raw),
            outcomes: outcomes(raw),
          })),
          size:
            mt.kind === 'quiz'
              ? db.quizFromMaterial(mt).questions.length
              : db.cardsFromMaterial(mt).length,
        };
      });
    return HttpResponse.json({ items });
  }),
  http.post('/api/review/ratings', async ({ request }) => {
    const body = (await request.json()) as {
      materialId: string;
      itemId: string;
      rating: number;
      session?: ReviewSessionRef;
      attempt?: { id: string; startedAt: string };
    };
    // Embedded sets record nothing; the study page never sends their ratings.
    if (db.materials.find((x) => x.id === body.materialId)?.parentMaterialId)
      return new HttpResponse(null, { status: 422 });
    rate(body.materialId, body.itemId, body.rating === 1);
    if (body.session)
      answer(body.session, body.materialId, body.itemId, {
        kind: 'card',
        rating: body.rating,
      });
    if (body.attempt)
      recordCard(body.attempt, body.materialId, body.itemId, body.rating);
    return new HttpResponse(null, { status: 204 });
  }),
  // Grades one question, rates it from the score and returns its key.
  http.post('/api/review/check', async ({ request }) => {
    const body = (await request.json()) as {
      materialId: string;
      itemId: string;
      answers: Answers;
      session?: ReviewSessionRef;
    };
    const mt = db.materials.find(
      (x) => x.id === body.materialId && x.kind === 'quiz'
    );
    const question = mt
      ? db
          .quizFromMaterial(mt)
          .questions.find((item) => item.id === body.itemId)
      : undefined;
    if (!question) return new HttpResponse(null, { status: 404 });
    const graded = gradeQuestions([question], body.answers);
    const score = graded.max > 0 ? graded.awarded / graded.max : 0;
    rate(body.materialId, body.itemId, score < 0.5);
    const before = questionChecks.get(`${body.materialId}/${body.itemId}`);
    questionChecks.set(`${body.materialId}/${body.itemId}`, {
      at: new Date().toISOString(),
      misses: (before?.misses ?? 0) + (score < 1 ? 1 : 0),
      result: score >= 1 ? 'right' : score > 0 ? 'partial' : 'wrong',
    });
    if (body.session)
      answer(body.session, body.materialId, body.itemId, {
        answers: body.answers,
        correct: graded.awarded,
        graded: graded.questions[0],
        kind: 'question',
        // ScoreRating: below 0.5 Again, below 0.7 Hard, otherwise Good.
        rating: score < 0.5 ? 1 : score < 0.7 ? 2 : 3,
        total: graded.max,
      });
    return HttpResponse.json({
      correct: graded.awarded,
      question: graded.questions[0],
      total: graded.max,
    });
  }),
];
