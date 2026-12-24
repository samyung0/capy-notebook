import { parseHTML } from 'linkedom';
import { act, type ReactNode, useState } from 'react';
import { expect, it, vi } from 'vitest';
import { getLocale, m } from '@/i18n';
import { blankQuestion, type Question } from './types';

/* A bank question's Insert lists films with no quiz to bound them (Epo
   2026-12-22): every film the person can open, the one picked then copied by
   the question's save. A quiz's links the one picked first (Epo 2026-12-24). */

getLocale();
const { document, window } = parseHTML(
  '<!doctype html><html><body></body></html>'
);
Object.assign(globalThis, { document, IS_REACT_ACT_ENVIRONMENT: true, window });
Object.assign(document, { oninput: null });

vi.mock('@/components/ui/Dialog', () => ({ useIsPhone: () => false }));
// Menus stand open.
vi.mock('@/components/ui/Popover', () => {
  const Shown = ({ children }: { children?: ReactNode }) => <>{children}</>;
  return {
    Popover: Shown,
    PopoverClose: Shown,
    PopoverContent: Shown,
    PopoverTrigger: () => null,
    useMenuOpenAutoFocus: () => undefined,
  };
});
// Its tooltip needs a layout this DOM has none of.
vi.mock('@/components/ui/ToolbarButton', () => ({ ToolbarButton: () => null }));
vi.mock('./editorFields', async (original) => ({
  ...(await original<typeof import('./editorFields')>()),
  AnswerTypeSelect: () => null,
  MarksInput: () => null,
}));
vi.mock('./TextEditor', () => ({ TextEditor: () => null }));
const { linkFilms } = vi.hoisted(() => ({ linkFilms: vi.fn(async () => {}) }));
vi.mock('@/api/hooks', async (original) => ({
  ...(await original<typeof import('@/api/hooks')>()),
  useLinkFilms: () => ({ mutateAsync: linkFilms }),
  useMaterial: (id: string | null) => ({
    data: id ? { workspaceId: 'ws_a' } : undefined,
  }),
}));
vi.mock('@/features/notes/blocks/EmbedPickDialog', () => ({
  EmbedPickDialog: ({
    kind,
    onInsert,
    workspaceId,
  }: {
    kind: string;
    onInsert: (id: string) => void;
    workspaceId?: string;
  }) => (
    <button
      data-picker={`${kind} ${workspaceId ?? 'everywhere'}`}
      onClick={() => onInsert('f_wave')}
      type="button"
    />
  ),
}));
vi.mock('@/features/films/FilmView', () => ({ FilmView: () => null }));
vi.mock('@/features/flashcards/AppFilmFile', () => ({
  default: () => null,
}));

const { createRoot } = await import('react-dom/client');
const { QuestionCard } = await import('./QuestionCard');

let current: Question;
function Card({ anyFilm, quizId }: { anyFilm?: boolean; quizId?: string }) {
  const [question, setQuestion] = useState(() => {
    const blank = blankQuestion();
    const [part] = blank.parts;
    return {
      ...blank,
      parts: [
        { ...part, blocks: [{ text: 'What moves?', type: 'text' as const }] },
      ],
    } as Question;
  });
  current = question;
  return (
    <QuestionCard
      addPartInFooter
      anyFilm={anyFilm}
      question={question}
      quizId={quizId}
      uploadSample={async () => ({ board: 'b', image: 'i' })}
      write={(next) => {
        setQuestion(next);
        return true;
      }}
    />
  );
}

/** Picks a film in the question's Insert menu; answers the picker it used. */
async function insertFilm(card: ReactNode) {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const open = (label: string) =>
    act(async () =>
      [...host.querySelectorAll('button')]
        .find((element) => element.textContent === label)
        ?.click()
    );
  await act(async () => root.render(card));
  await open('What moves?');
  await open(m.editor_manim_film());
  const pick = await vi.waitUntil(() =>
    host.querySelector<HTMLButtonElement>('[data-picker]')
  );
  await act(async () => pick.click());
  await act(async () => root.unmount());
  host.remove();
  return pick.dataset.picker;
}

const film = { fileId: 'f_wave', type: 'film' };

it("inserts any of the person's films into a bank question", async () => {
  expect(await insertFilm(<Card anyFilm />)).toBe('film everywhere');
  expect(current.parts[0].blocks).toContainEqual(film);
  expect(linkFilms).not.toHaveBeenCalled();
});

it('links the film into a quiz before inserting it', async () => {
  expect(await insertFilm(<Card quizId="q_1" />)).toBe('film ws_a');
  expect(current.parts[0].blocks).toContainEqual(film);
  expect(linkFilms).toHaveBeenCalledWith({
    fileIds: ['f_wave'],
    materialId: 'q_1',
  });
});
