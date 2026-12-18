/* ============================================================
   Custom fenced blocks — the markdown source-of-truth encoding for generated
   study materials. Quizzes and flashcards embed their structured payload in a
   fenced block whose language is the artifact kind:

     ```quiz
     questions: [ ... ]
     ```

     ```flashcards
     cards: [ ... ]
     ```

   The payload is YAML (JSON parses too). `parseEmbeddedFence` reads a note's
   fences for agent writes (notes/markdownConvert.ts), paste and import
   (notes/pendingRefs.ts); the MSW mock derives the typed quiz and card views
   the UI expects; writing them is blocks/shared.ts's.
   ============================================================ */
import YAML from 'yaml';
import type { CardFilm, CardImage, Question } from '@/api/types';
import { validateQuestions } from '@/features/questions/validation';

export interface QuizBlock {
  questions: Question[];
}
/** Each face holds at most one visual, shown under its text: a picture (the
 * set's editor asset) or a film (a live link to a file), never both. */
export interface FlashcardContent {
  back: string;
  backFilm?: CardFilm;
  backImage?: CardImage;
  film?: CardFilm;
  front: string;
  id: string;
  image?: CardImage;
}
export interface FlashcardsBlock {
  cards: FlashcardContent[];
}

/** Return the body of the first ```<lang> fenced block in content, or null. */
export function extractFence(content: string, lang: string): string | null {
  const lines = content.split('\n');
  const open = '```' + lang;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim() !== open) continue;
    const body: string[] = [];
    for (let j = i + 1; j < lines.length; j++) {
      if (lines[j].trim() === '```') return body.join('\n');
      body.push(lines[j]);
    }
    return body.join('\n'); // unterminated fence
  }
  return null;
}

function parseQuizYaml(body: string): QuizBlock {
  const doc: unknown = YAML.parse(body);
  if (!doc || typeof doc !== 'object' || !('questions' in doc))
    throw new Error('Quiz data needs a questions array.');
  return { questions: validateQuestions(doc.questions) };
}

function parseFlashcardsYaml(body: string): FlashcardsBlock {
  try {
    const doc = (YAML.parse(body) ?? {}) as { cards?: unknown };
    return {
      cards: Array.isArray(doc.cards) ? (doc.cards as FlashcardContent[]) : [],
    };
  } catch {
    return { cards: [] };
  }
}

export function parseQuizBlock(content: string): QuizBlock {
  const body = extractFence(content, 'quiz');
  if (body == null) return { questions: [] };
  return parseQuizYaml(body);
}

export function parseFlashcardsBlock(content: string): FlashcardsBlock {
  const body = extractFence(content, 'flashcards');
  if (body == null) return { cards: [] };
  return parseFlashcardsYaml(body);
}

/** Parse a raw ```quiz fence body (used by the Plate renderer). */
export function parseQuizFenceBody(body: string): QuizBlock {
  return parseQuizYaml(body);
}

/** A quiz or flashcard set to create under a note from its fence. */
export type EmbeddedDraft =
  | { kind: 'quiz'; questions: unknown[] }
  | { kind: 'flashcards'; cards: { back: string; front: string }[] };

/** Read a ```quiz or ```flashcards fence body, the one reading for agent
 * writes, paste and import: a non-empty questions list, or cards each with a
 * front and a back. Throws saying what is wrong; the questions themselves are
 * checked where the row is created. */
export function parseEmbeddedFence(
  kind: EmbeddedDraft['kind'],
  body: string
): EmbeddedDraft {
  let parsed: unknown;
  try {
    parsed = YAML.parse(body);
  } catch (error) {
    throw new Error(`is not YAML: ${(error as Error).message}`, {
      cause: error,
    });
  }
  const doc = (parsed ?? {}) as { cards?: unknown; questions?: unknown };
  if (kind === 'quiz') {
    if (!Array.isArray(doc.questions) || doc.questions.length === 0)
      throw new Error('needs a non-empty questions list');
    return { kind, questions: doc.questions };
  }
  const cards = doc.cards;
  if (
    !Array.isArray(cards) ||
    cards.length === 0 ||
    !cards.every(
      (card) =>
        typeof card?.front === 'string' &&
        card.front.trim() &&
        typeof card?.back === 'string' &&
        card.back.trim()
    )
  )
    throw new Error('needs cards, each with a front and a back');
  return {
    cards: cards.map((card) => ({ back: card.back, front: card.front })),
    kind,
  };
}
