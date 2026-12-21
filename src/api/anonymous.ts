import { withCodingOutputs } from '@/features/quizzes/coding/submit';
import { answersForCheck } from '@/features/quizzes/drawing/drawingValue';
import type { Answers } from '@/features/quizzes/grade';
import { ApiError, parseErrorBody } from './client';
import type {
  AnonymousFilm,
  GradeAnonymousQuizReq,
  GradedQuestion,
  Question,
} from './types';

/**
 * Images and checks of shared standalone quizzes, flashcard sets and notes, the
 * same for every visitor; `token` is the `{id}.{signature}` from the link. The
 * site Worker renders the pages themselves; images go through its `/p/` routes,
 * which verify the token and cache at the edge. A check calls the API directly
 * so its rate limit sees the visitor's address.
 */
async function publicJson<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    ...init,
    headers: { Accept: 'application/json', ...init?.headers },
  });
  if (!response.ok) {
    // Machine codes such as question_no_answers arrive in errors[].message.
    const body = parseErrorBody(await response.json().catch(() => null));
    throw new ApiError(
      response.status,
      response.statusText,
      body?.message ?? body?.detail,
      body
    );
  }
  return (await response.json()) as T;
}

/** Read on demand. Short-lived film links must stay out of cached page HTML.
 * A note's link reads its film blocks and its embedded sets' card films. */
export const anonymousNoteFilm = (
  token: string,
  fileId: string,
  signal: AbortSignal
) =>
  publicJson<AnonymousFilm>(
    `/api/public/notes/${encodeURIComponent(token)}/films/${encodeURIComponent(fileId)}`,
    { signal }
  );

/** The same for a film on a shared set's card. */
export const anonymousFlashcardFilm = (
  token: string,
  fileId: string,
  signal: AbortSignal
) =>
  publicJson<AnonymousFilm>(
    `/api/public/flashcards/${encodeURIComponent(token)}/films/${encodeURIComponent(fileId)}`,
    { signal }
  );

export const anonymousQuizFilm = (
  token: string,
  fileId: string,
  signal: AbortSignal
) =>
  publicJson<AnonymousFilm>(
    `/api/public/quizzes/${encodeURIComponent(token)}/films/${encodeURIComponent(fileId)}`,
    { signal }
  );

/** The image URL a signed-out page renders for one of a quiz's assets. */
export const anonymousAssetUrl = (token: string, assetId: string) =>
  `/p/quizzes/${token}/assets/${assetId}`;

/** The same for a shared flashcard set's card images. */
export const anonymousFlashcardAssetUrl = (token: string, assetId: string) =>
  `/p/flashcards/${token}/assets/${assetId}`;

/** The same for a shared note's images. */
export const anonymousNoteAssetUrl = (token: string, assetId: string) =>
  `/p/notes/${token}/assets/${assetId}`;

const ASSET_ROUTE = /\/assets\/([^/]+)$/;

/** A shared page's board route for one of its board assets, beside the asset
 * route `assetUrl` names it by: its board JSON (workers/site/public.ts). */
export const anonymousBoardUrl = (assetUrl: string) =>
  assetUrl.replace(ASSET_ROUTE, '/boards/$1');

export function loadAnonymousQuizAnswer(
  token: string,
  questionId: string,
  embedId?: string
) {
  const path = embedId
    ? `notes/${token}/quizzes/${embedId}`
    : `quizzes/${token}`;
  return publicJson<Question>(
    `/api/public/${path}/answer?questionId=${encodeURIComponent(questionId)}`
  );
}

/** Checks one question of a shared quiz; the result carries its key, so the
 * page shows it and keeps it in this browser. An answered open part comes back
 * Not marked. */
export const gradeAnonymousQuiz = async (
  token: string,
  body: GradeAnonymousQuizReq
) =>
  publicJson<GradedQuestion>(`/api/public/quizzes/${token}/grade`, {
    body: JSON.stringify(
      await withDrawingsSent(body, `/api/public/quizzes/${token}`)
    ),
    headers: { 'Content-Type': 'application/json' },
    method: 'POST',
  });

/** The same for a quiz embedded in a shared note, through the note's link (the
 * quiz has none of its own); it stores nothing. */
export const gradeAnonymousNoteQuiz = async (
  token: string,
  quizId: string,
  body: GradeAnonymousQuizReq
) =>
  publicJson<GradedQuestion>(
    `/api/public/notes/${token}/quizzes/${quizId}/grade`,
    {
      body: JSON.stringify(
        await withDrawingsSent(
          body,
          `/api/public/notes/${token}/quizzes/${quizId}`
        )
      ),
      headers: { 'Content-Type': 'application/json' },
      method: 'POST',
    }
  );

/** A drawing goes as its board and image, without its pictures: a shared page
 * never marks it or stores it. */
const withDrawingsSent = async (body: GradeAnonymousQuizReq, path: string) => ({
  ...body,
  answers: await answersForCheck(
    await withCodingOutputs(body.answers as Answers, () =>
      publicJson(
        `${path}/coding-inputs?questionId=${encodeURIComponent(body.questionId)}`
      )
    ),
    false
  ),
});
