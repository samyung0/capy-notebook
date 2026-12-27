import { parseHTML } from 'linkedom';
import { act, type ReactNode, useState } from 'react';
import { expect, it, vi } from 'vitest';
import { getLocale, m } from '@/i18n';
import { blankQuestion, type Question } from './types';

/* A bank question's Insert lists films with no quiz to bound them (Epo
   2026-12-22): every film the person can open, the one picked then copied by
   the question's save. */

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
vi.mock('@/api/hooks', async (original) => ({
  ...(await original<typeof import('@/api/hooks')>()),
  useMaterial: () => ({ data: undefined }),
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

const { createRoot } = await import('react-dom/client');
const { QuestionCard } = await import('./QuestionCard');

let current: Question;
function Card({ anyFilm }: { anyFilm?: boolean }) {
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
      uploadSample={async () => ({ board: 'b', image: 'i' })}
      write={(next) => {
        setQuestion(next);
        return true;
      }}
    />
  );
}

it("inserts any of the person's films into a bank question", async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const button = (label: string) =>
    [...host.querySelectorAll('button')].find(
      (element) => element.textContent === label
    );
  const open = (label: string) => act(async () => button(label)?.click());

  // A question with neither a bank nor a quiz offers none.
  await act(async () => root.render(<Card key="none" />));
  await open('What moves?');
  expect(button(m.question_ui_table())).toBeTruthy();
  expect(button(m.editor_manim_film())).toBeFalsy();

  await act(async () => root.render(<Card anyFilm key="bank" />));
  await open('What moves?');
  await open(m.editor_manim_film());
  await vi.waitFor(() =>
    expect(host.querySelector('[data-picker="film everywhere"]')).toBeTruthy()
  );
  await act(async () =>
    host.querySelector<HTMLButtonElement>('[data-picker]')?.click()
  );
  expect(current.parts[0].blocks).toContainEqual({
    fileId: 'f_wave',
    type: 'film',
  });
  await act(async () => root.unmount());
});
