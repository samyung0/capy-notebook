import { QueryClient, useMutation } from '@tanstack/react-query';
import { parseHTML } from 'linkedom';
import { expect, it, vi } from 'vitest';
import type {
  AssignmentFormReq,
  DroppedAsset,
  ItemBank,
  ItemBankQuestion,
} from '@/api/types';
import type { GradedSource } from '@/features/study/assignments/gradedSource';
import { getLocale, m } from '@/i18n';

// The locale resolves before a window exists, then linkedom's document goes
// in before react-dom/client loads.
getLocale();
const { document, window } = parseHTML(
  '<!doctype html><html><body><div id="root"></div></body></html>'
);
Object.assign(globalThis, { document, IS_REACT_ACT_ENVIRONMENT: true, window });

const question = (id: string, text: string, marks: number) =>
  ({
    createdAt: '2026-11-12T10:00:00Z',
    id,
    question: {
      id: `q_${id}`,
      labels: 'letters',
      layout: 'paper',
      parts: [
        {
          answer: { accepted: ['water'], type: 'short' },
          blocks: [{ text, type: 'text' }],
          id: `p_${id}`,
          marks,
          solution: [],
        },
      ],
      stem: [],
    },
    tags: ['osmosis'],
    updatedAt: '2026-11-12T10:00:00Z',
  }) satisfies ItemBankQuestion;

const create = vi.hoisted(() =>
  vi.fn(() =>
    Promise.resolve({
      assignmentId: 'as_1',
      droppedAssets: [] as DroppedAsset[],
      id: 'qz_1',
    })
  )
);
const copy = vi.hoisted(() => vi.fn());
// Next's check: what it answers would be left out.
const dropped = vi.hoisted((): { now: DroppedAsset[] } => ({ now: [] }));
const check = vi.hoisted(() =>
  vi.fn(() => Promise.resolve({ droppedAssets: dropped.now }))
);
const toast = vi.hoisted(() => vi.fn());
vi.mock('@/components/ui/userToast', () => ({ userToast: toast }));
vi.mock('@/api/hooks', () => ({
  useCopyBankQuestions: () => ({ isPending: false, mutate: copy }),
  useCreateBankQuiz: () => ({ isPending: false, mutateAsync: create }),
}));
const bank = (
  id: string,
  name: string,
  count: number,
  role: ItemBank['role']
): ItemBank => ({
  count,
  description: '',
  id,
  isDefault: id === 'bk_me',
  name,
  owner:
    role === 'owner'
      ? { id: 'u_me', name: 'Kate Malone' }
      : { id: 'u_lee', name: 'Ms Lee' },
  privacy: 'private',
  publicOnly: false,
  role,
  shares: [],
  updatedAt: '2026-12-01T10:00:00Z',
});
// The check is a mutation of its own, so leaving before it answers is real.
const client = new QueryClient();
vi.mock('@/api/itemBanks', () => ({
  useCheckBankQuiz: () => useMutation({ mutationFn: check }, client),
  useItemBankQuestions: () => ({
    data: {
      pageParams: [''],
      pages: [
        {
          items: [
            question('bq1', 'Define osmosis.', 1),
            question('bq2', 'Explain turgor.', 2),
          ],
          total: 2,
        },
      ],
    },
    hasNextPage: false,
    isError: false,
    isPending: false,
  }),
  useItemBanks: () => ({
    data: [
      bank('bk_me', '', 2, 'owner'),
      bank('bk_cells', 'Biology — cells', 2, 'owner'),
      bank('bk_chem', 'Year 10 Chemistry', 5, 'viewer'),
    ],
  }),
  useItemBankTags: () => ({ data: [{ count: 2, name: 'osmosis' }] }),
}));
// The cards draw their pictures only near the screen; linkedom has no
// IntersectionObserver.
vi.mock('@/lib/useNear', () => ({ useNear: () => false }));
vi.mock('@tanstack/react-router', () => ({ useNavigate: () => vi.fn() }));
vi.mock('@/components/app/ListToolbar', () => ({
  FilterPopover: () => null,
  toggleValue: () => [],
}));
vi.mock('@/components/app/ListEnd', () => ({ ListEnd: () => null }));
// A phone's select of banks; linkedom has no form elements for Radix.
vi.mock('@/components/ui/Select', () => ({
  Select: () => null,
  SelectContent: () => null,
  SelectGroup: () => null,
  SelectItem: () => null,
  SelectLabel: () => null,
  SelectTrigger: () => null,
  SelectValue: () => null,
}));
// The dialog stays mounted while closed, as Radix keeps it for its animation.
vi.mock('@/components/ui/Dialog', () => ({
  ConfirmDialog: ({
    children,
    confirmLabel,
    onConfirm,
    title,
  }: {
    children: import('react').ReactNode;
    confirmLabel: string;
    onConfirm: () => void;
    title: string;
  }) => (
    <div data-confirm>
      <h2>{title}</h2>
      {children}
      <button onClick={onConfirm} type="button">
        {confirmLabel}
      </button>
    </div>
  ),
  SimpleDialog: ({
    action,
    children,
    footer,
  }: Record<string, import('react').ReactNode>) => (
    <>
      {children}
      <p data-note>{footer}</p>
      {action}
    </>
  ),
}));

const { act } = await import('react');
const { createRoot } = await import('react-dom/client');
const { BankQuestionsDialog, useBankPicker } = await import('./BankPicker');

const form = { kind: 'marked', title: 'Cells check' } as AssignmentFormReq;

// New graded quiz's: Next checks the pick and hands it on, and its Settings
// sends it.
function Harness() {
  const send = (source: GradedSource) => void source.send(form);
  const { body, leftOutDialog, next, note, stopCheck } = useBankPicker({
    active: true,
    graded: true,
    label: m.action_continue(),
    onMade: () => {},
    title: () => 'Biology quiz 1',
    workspaceId: 'ws_bio',
  });
  return (
    <>
      {body}
      <p data-note>{note}</p>
      <button onClick={() => next(send)} type="button">
        {m.action_next()}
      </button>
      <button onClick={stopCheck} type="button">
        {m.action_back()}
      </button>
      {leftOutDialog(send)}
    </>
  );
}

const click = (element: Element | null | undefined) =>
  act(async () => {
    element?.dispatchEvent(new window.Event('click', { bubbles: true }));
  });
/** Waits for what the check's answer brings. */
const answered = (seen: () => void) =>
  vi.waitFor(async () => {
    await act(async () => {});
    seen();
  });
const byText = (selector: string, text: string) =>
  [...document.querySelectorAll(selector)].find((element) =>
    element.textContent?.includes(text)
  );
const note = () => document.querySelector('[data-note]')?.textContent ?? '';
/** A question card's pick button, by its text. */
const pick = (text: string) =>
  document.querySelector(
    `[aria-label="${m.files_select_item({ name: text })}"]`
  );

// From the bank: every bank the user reaches in a column, theirs then those
// shared with them, each with its count; a click on a card picks it; the
// picks, in the order picked, go to the server as one copy, and switching
// banks starts the picks over.
it('copies the questions picked from the bank shown', async () => {
  const root = createRoot(document.getElementById('root') as never);
  await act(async () => root.render(<Harness />));
  expect(
    [...document.querySelectorAll('h3, [role=tab]')].map(
      (row) => row.textContent
    )
  ).toEqual([
    m.bank_my_banks(),
    `${m.bank_my_bank()}2`,
    'Biology — cells2',
    m.bank_shared_with_me(),
    'Year 10 Chemistry5',
  ]);

  await click(pick('Explain turgor.'));
  await click(pick('Define osmosis.'));
  expect(note()).toContain(m.question_ui_question_count({ count: 2 }));
  expect(note()).toContain(m.question_ui_marks({ count: 3 }));
  await click(byText('button', m.action_next()));
  expect(create).toHaveBeenCalledWith({
    bankId: 'bk_me',
    gradedQuiz: form,
    questionIds: ['bq2', 'bq1'],
    title: 'Biology quiz 1',
  });

  await click(byText('[role=tab]', 'Biology — cells'));
  expect(note()).toBe('');
  await click(byText('button', m.bank_select_all({ count: 2 })));
  expect(note()).toContain(m.question_ui_question_count({ count: 2 }));

  // A bank shared to view copies too.
  create.mockClear();
  await click(byText('[role=tab]', 'Year 10 Chemistry'));
  await click(pick('Explain turgor.'));
  await click(byText('button', m.action_next()));
  expect(create).toHaveBeenCalledWith(
    expect.objectContaining({ bankId: 'bk_chem', questionIds: ['bq2'] })
  );
  await act(async () => root.unmount());
});

// A film over the caller's file limit stays out of the copy, which says so
// (Epo 2026-12-23): the new quiz's and the quiz editor's.
it('says a film was left out as too large', async () => {
  const film = {
    assetId: 'f_1',
    limitBytes: 10 << 20,
    name: 'Wave.cmv',
    questionId: 'bq2',
  };
  const title = m.copy_file_left_out({ mb: 10, names: 'Wave.cmv' });
  create.mockResolvedValueOnce({
    assignmentId: 'as_1',
    droppedAssets: [film],
    id: 'qz_1',
  });
  const root = createRoot(document.getElementById('root') as never);
  await act(async () => root.render(<Harness />));
  await click(pick('Explain turgor.'));
  await click(byText('button', m.action_next()));
  expect(toast).toHaveBeenCalledExactlyOnceWith({ title });

  toast.mockClear();
  const onAdd = vi.fn();
  copy.mockImplementationOnce((_body, { onSuccess }) =>
    onSuccess({ droppedAssets: [film], questions: [] })
  );
  await act(async () =>
    root.render(
      <BankQuestionsDialog
        existing={[]}
        onAdd={onAdd}
        onClose={() => {}}
        open
        quizId="qz_1"
      />
    )
  );
  await click(pick('Explain turgor.'));
  await click(byText('button', m.bank_add_one_question()));
  expect(toast).toHaveBeenCalledExactlyOnceWith({ title });
  expect(onAdd).toHaveBeenCalledWith([]);
  await act(async () => root.unmount());
});

// A picked question that cannot be copied is named on Next, by number and why
// (Epo 2026-12-23, "On Continue"); going on leaves it out of the picks.
it('names the picked questions that cannot be copied on Next', async () => {
  dropped.now = [{ assetId: 'f_1', number: 2, questionId: 'bq2' }];
  create.mockClear();
  const root = createRoot(document.getElementById('root') as never);
  await act(async () => root.render(<Harness />));
  await click(byText('button', m.bank_select_all({ count: 2 })));
  await click(byText('button', m.action_next()));
  await answered(() =>
    expect(document.querySelector('[data-confirm]')?.textContent).toBe(
      [
        m.bank_question_cannot_copy({ numbers: '2' }),
        m.bank_question_film_gone({ numbers: '2' }),
        m.bank_continue_without_one(),
      ].join('')
    )
  );
  expect(create).not.toHaveBeenCalled();
  await click(byText('button', m.bank_continue_without_one()));
  expect(create).toHaveBeenCalledWith(
    expect.objectContaining({ questionIds: ['bq1'] })
  );
  expect(note()).toContain(m.question_ui_one_question());
  dropped.now = [];
  await act(async () => root.unmount());
});

// Back while Next checks leaves the picker, on a phone the only way out, and
// the answer then goes nowhere.
it('drops the check when left before it answers', async () => {
  let answer = (_: { droppedAssets: DroppedAsset[] }) => {};
  check.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        answer = resolve;
      })
  );
  create.mockClear();
  const root = createRoot(document.getElementById('root') as never);
  await act(async () => root.render(<Harness />));
  await click(byText('button', m.bank_select_all({ count: 2 })));
  await click(byText('button', m.action_next()));
  await answered(() =>
    expect(document.querySelector('[inert]')).not.toBeNull()
  );
  await click(byText('button', m.action_back()));
  await answered(() => expect(document.querySelector('[inert]')).toBeNull());
  await act(async () => {
    answer({ droppedAssets: [] });
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  expect(create).not.toHaveBeenCalled();
  await act(async () => root.unmount());
});

// The quiz editor's From the bank starts empty each time it opens, so a
// second open never adds the last picks again.
it('starts the quiz dialog over each time it opens', async () => {
  const root = createRoot(document.getElementById('root') as never);
  const render = (open: boolean) =>
    act(async () =>
      root.render(
        <BankQuestionsDialog
          existing={[]}
          onAdd={() => {}}
          onClose={() => {}}
          open={open}
          quizId="qz_1"
        />
      )
    );
  await render(true);
  await click(pick('Explain turgor.'));
  expect(note()).toContain(m.question_ui_one_question());
  await click(byText('button', m.bank_add_one_question()));
  expect(copy).toHaveBeenCalledWith(
    { bankId: 'bk_me', questionIds: ['bq2'] },
    expect.anything()
  );
  await render(false);
  await render(true);
  expect(note()).toBe('');
  expect(byText('button', m.bank_add_questions_none())).toBeTruthy();
  await act(async () => root.unmount());
});
