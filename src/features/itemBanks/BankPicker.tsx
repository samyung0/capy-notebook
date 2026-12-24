import { type ReactNode, useMemo, useRef, useState } from 'react';
import { useCopyBankQuestions, useCreateBankQuiz } from '@/api/hooks';
import {
  useCheckBankQuiz,
  useItemBankQuestions,
  useItemBanks,
  useItemBankTags,
} from '@/api/itemBanks';
import type {
  AssignmentFormReq,
  DroppedAsset,
  ItemBank,
  ItemBankQuestion,
  Question,
} from '@/api/types';
import { ErrorState } from '@/components/app/ErrorState';
import { ItemGrid, ItemPick } from '@/components/app/ItemCard';
import { ListEnd } from '@/components/app/ListEnd';
import { FilterPopover, toggleValue } from '@/components/app/ListToolbar';
import { Button } from '@/components/ui/Button';
import { ConfirmDialog, SimpleDialog } from '@/components/ui/Dialog';
import { SkeletonList, Spinner } from '@/components/ui/feedback';
import { SearchInput } from '@/components/ui/SearchInput';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/Select';
import { Tabs } from '@/components/ui/Tabs';
import { userToast } from '@/components/ui/userToast';
import {
  collectSelectionPages,
  type PickContext,
} from '@/features/files/useFileSelection';
import { questionMarks } from '@/features/questions/types';
import { quizCapsIssue, quizCounts } from '@/features/questions/validation';
import type { GradedSource } from '@/features/study/assignments/gradedSource';
import { m } from '@/i18n';
import { unexpectedErrorId } from '@/lib/errors';
import { questionsLeftOut, toastLeftOut } from '@/lib/leftOut';
import { useDebounced } from '@/lib/useDebounced';
import { PickerQuestionCard } from './BankQuestionItems';
import { bankName } from './bankText';

/** The questions picked from one bank, in the order picked. */
interface Picked {
  bankId: string;
  items: ItemBankQuestion[];
}

/**
 * New quiz's From the bank (Epo 2026-12-03, board Picker): every bank the
 * caller reaches, theirs then those shared with them, each with its count;
 * Search, Filter by tag, Select all, and the bank's questions as its page's
 * cards, a click picking or unpicking one. The primary button copies the
 * picked questions, images and all, into a new quiz: the server's
 * `POST /api/item-banks/{bank}/quizzes`, so a later bank edit never reaches
 * it. Picks belong to the bank shown: switching banks starts them over. The
 * body mounts on the tab's first visit, so the banks load only then.
 */
export function useBankPicker({
  active,
  graded,
  label,
  onMade,
  title,
  workspaceId,
}: {
  /** The tab is showing. */
  active: boolean;
  /** New graded quiz's: its pick goes on to Settings, which says a failure. */
  graded: boolean;
  /** The primary button's label. */
  label: string;
  onMade: (quizId: string, assignmentId?: string) => void;
  /** The new quiz's title, worked out when it is made. */
  title: () => string;
  workspaceId: string;
}) {
  const { body, note, picked, setPicked, tooLarge } = useBankPicks({ active });
  const { isPending: creating, mutateAsync: create } = useCreateBankQuiz(
    workspaceId,
    graded ? { errorToast: false } : undefined
  );
  const ready = picked.items.length > 0 && !tooLarge;
  // Made with its graded quiz when there is one, else on its own.
  const make = (
    name: string,
    { bankId, items }: Picked,
    gradedQuiz?: AssignmentFormReq
  ) =>
    create({
      bankId,
      gradedQuiz,
      questionIds: items.map((item) => item.id),
      title: name,
    }).then((material) => {
      toastLeftOut(material.droppedAssets);
      onMade(material.id, material.assignmentId);
    });
  const action = (
    <Button
      disabled={creating || !ready}
      onClick={() => void make(title(), picked).catch(() => undefined)}
      type="button"
    >
      {creating ? <Spinner /> : label}
    </Button>
  );
  // New graded quiz's Next: the picks go on to its Settings, which sends them,
  // once each can be copied into the workspace; else a dialog names those that
  // can't and why, and goes on without them (Epo 2026-12-23, "On Continue").
  const {
    isPending: checking,
    mutate: check,
    reset: stopCheck,
  } = useCheckBankQuiz();
  const [dropped, setDropped] = useState<DroppedAsset[]>([]);
  const leftOut = questionsLeftOut(dropped);
  const source = (picks: Picked): GradedSource => {
    const name = title();
    return { name, send: (gradedQuiz) => make(name, picks, gradedQuiz) };
  };
  const next = (onNext: (source: GradedSource) => void) =>
    check(
      {
        bankId: picked.bankId,
        questionIds: picked.items.map((item) => item.id),
        workspaceId,
      },
      {
        onSuccess: ({ droppedAssets }) => {
          if (questionsLeftOut(droppedAssets)) setDropped(droppedAssets);
          else onNext(source(picked));
        },
      }
    );
  const leftOutDialog = (onNext: (source: GradedSource) => void) =>
    leftOut && (
      <ConfirmDialog
        confirmBelow
        confirmLabel={
          leftOut.count === 1
            ? m.bank_continue_without_one()
            : m.bank_continue_without()
        }
        danger={false}
        onClose={() => setDropped([])}
        onConfirm={() => {
          const gone = new Set(
            dropped
              .filter((asset) => asset.number)
              .map((asset) => asset.questionId)
          );
          const rest = {
            ...picked,
            items: picked.items.filter((item) => !gone.has(item.id)),
          };
          setPicked(rest);
          onNext(source(rest));
        }}
        open
        title={
          leftOut.count === 1
            ? m.bank_question_cannot_copy(leftOut)
            : m.bank_questions_cannot_copy(leftOut)
        }
      >
        <div className="flex flex-col gap-2 text-[0.9375rem] sm:text-base">
          {leftOut.reasons.map((reason) => (
            <p key={reason}>{reason}</p>
          ))}
        </div>
      </ConfirmDialog>
    );
  return {
    action,
    // Next sends the picks it checked, so they hold still until it answers.
    body: body && (
      <div className="contents" inert={checking}>
        {body}
      </div>
    ),
    checking,
    leftOutDialog,
    next,
    note,
    ready,
    stopCheck,
  };
}

/**
 * The quiz editor's From the bank (Epo 2026-11-15, boards Main and Phone): the
 * same picker in a dialog, whose "Add N questions" copies the picked questions,
 * images and all, for the quiz (`POST /api/quizzes/{id}/bank-questions`) and
 * hands the copies to `onAdd` to insert. The picks count against the quiz's
 * bounds with the questions it already holds.
 */
export function BankQuestionsDialog({
  existing,
  onAdd,
  onClose,
  open,
  quizId,
}: {
  /** The quiz's questions now. */
  existing: Question[];
  onAdd: (questions: Question[]) => void;
  onClose: () => void;
  open: boolean;
  quizId: string;
}) {
  const { body, note, picked, tooLarge } = useBankPicks({
    active: open,
    existing,
    freshOnOpen: true,
  });
  const { isPending: copying, mutate: copy } = useCopyBankQuestions(quizId);
  const count = picked.items.length;
  return (
    <SimpleDialog
      action={
        <Button
          disabled={copying || count === 0 || !!tooLarge}
          onClick={() =>
            copy(
              {
                bankId: picked.bankId,
                questionIds: picked.items.map((item) => item.id),
              },
              {
                onSuccess: ({ droppedAssets, questions }) => {
                  toastLeftOut(droppedAssets);
                  onAdd(questions);
                },
              }
            )
          }
          type="button"
        >
          {copying ? (
            <Spinner />
          ) : count === 0 ? (
            m.bank_add_questions_none()
          ) : count === 1 ? (
            m.bank_add_one_question()
          ) : (
            m.bank_add_questions({ count })
          )}
        </Button>
      }
      cardClassName="h-full"
      className="flex flex-col gap-0 sm:h-[88dvh]"
      compactFooter
      footer={
        note && (
          <p className="t-meta mr-auto flex min-w-0 items-center gap-1.5 self-center text-fg-muted max-sm:w-full">
            {note}
          </p>
        )
      }
      onClose={onClose}
      open={open}
      pending={copying}
      title={m.practice_tab_bank()}
      // Wide enough for its three columns (Epo 2026-11-20).
      width={1040}
    >
      {body}
    </SimpleDialog>
  );
}

const NO_PICKS: Picked = { bankId: '', items: [] };

/** The picker's body and the note under it (count and marks, or the quiz
 * bound the picks break with `existing`, the quiz's questions). */
function useBankPicks({
  active,
  existing = [],
  freshOnOpen = false,
}: {
  active: boolean;
  existing?: Question[];
  /** Each time `active` turns on, the picks, bank, search and filters start
   * over, so a dialog opened again never adds the last picks twice. */
  freshOnOpen?: boolean;
}) {
  // `opens` counts the fresh starts; 0 while never shown.
  const [shown, setShown] = useState({ active, opens: active ? 1 : 0 });
  const [picked, setPicked] = useState<Picked>(NO_PICKS);
  if (active !== shown.active) {
    const fresh = active && (freshOnOpen || shown.opens === 0);
    setShown({ active, opens: shown.opens + (fresh ? 1 : 0) });
    if (fresh) setPicked(NO_PICKS);
  }

  const marks = picked.items.reduce(
    (sum, item) => sum + questionMarks(item.question),
    0
  );
  // The picks add to the quiz: past its caps, none goes.
  const tooLarge = quizCapsIssue(
    quizCounts(existing),
    quizCounts([...existing, ...picked.items.map((item) => item.question)])
  );
  const note =
    picked.items.length === 0 ? null : tooLarge ? (
      <span className="text-tint-error-fg">{tooLarge}</span>
    ) : (
      <>
        <span className="font-semibold text-fg">
          {picked.items.length === 1
            ? m.question_ui_one_question()
            : m.question_ui_question_count({ count: picked.items.length })}
        </span>
        <span>·</span>
        <span>
          {marks === 1
            ? m.question_ui_one_mark()
            : m.question_ui_marks({ count: marks })}
        </span>
      </>
    );
  const body = shown.opens ? (
    <BankPickerBody key={shown.opens} onPick={setPicked} picked={picked} />
  ) : null;
  return { body, note, picked, setPicked, tooLarge };
}

/** A column's heading over a group of banks, as a menu's. */
function GroupHeading({ children }: { children: ReactNode }) {
  return (
    <h3 className="t-meta px-2.5 pt-1 pb-1.5 text-fg-muted">{children}</h3>
  );
}

function BankPickerBody({
  onPick,
  picked,
}: {
  onPick: (picked: Picked) => void;
  picked: Picked;
}) {
  const { data: banks, error, isError, refetch } = useItemBanks();
  if (isError)
    return (
      <ErrorState
        className="h-auto py-16"
        errorId={unexpectedErrorId(error)}
        onRetry={() => void refetch()}
        title={m.bank_load_failed()}
        variant="panel"
      />
    );
  if (!banks) return <SkeletonList count={6} rowHeight={52} />;
  const bankId = picked.bankId || banks[0].id;
  const pickBank = (next: string) => onPick({ bankId: next, items: [] });
  // The caller's banks, then those shared with them (Epo 2026-12-03).
  const groups = [
    {
      banks: banks.filter((bank) => bank.role === 'owner'),
      label: m.bank_my_banks(),
    },
    {
      banks: banks.filter((bank) => bank.role !== 'owner'),
      label: m.bank_shared_with_me(),
    },
  ].filter((group) => group.banks.length > 0);
  const tab = (bank: ItemBank) => ({
    label: (
      <span className="flex items-center gap-2">
        <span className="min-w-0 flex-1 truncate">{bankName(bank)}</span>
        <span className="shrink-0 font-normal text-fg-muted">{bank.count}</span>
      </span>
    ),
    value: bank.id,
  });
  // A wide dialog keeps the banks in a column on the left, grouped, each with
  // its question count, and the questions as cards; a narrow one, a phone's,
  // a select above them.
  return (
    <div className="@container flex min-h-0 flex-1 flex-col">
      <div className="flex min-h-0 flex-1 @3xl:flex-row flex-col @3xl:gap-6">
        {banks.length > 1 && (
          <div className="mb-3 @3xl:hidden">
            <Select onValueChange={pickBank} value={bankId}>
              <SelectTrigger aria-label={m.practice_tab_bank()}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {groups.map((group) => (
                  <SelectGroup key={group.label}>
                    <SelectLabel>{group.label}</SelectLabel>
                    {group.banks.map((bank) => (
                      <SelectItem
                        hint={bank.count}
                        key={bank.id}
                        value={bank.id}
                      >
                        {bankName(bank)}
                      </SelectItem>
                    ))}
                  </SelectGroup>
                ))}
              </SelectContent>
            </Select>
          </div>
        )}
        <div className="scroll-fade-y @3xl:block hidden w-52 shrink-0 overflow-y-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
          {groups.map((group) => (
            <section className="not-first:mt-2" key={group.label}>
              <GroupHeading>{group.label}</GroupHeading>
              <Tabs
                // Its rows' text closer to the column's edge (Epo 2026-11-20).
                className="[&>[role=tab]]:px-2.5"
                onChange={pickBank}
                orientation="vertical"
                tabs={group.banks.map(tab)}
                value={bankId}
              />
            </section>
          ))}
        </div>
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          {/* Keyed, so a bank's search and tags start over with it. */}
          <BankQuestions
            bankId={bankId}
            key={bankId}
            onPick={(items) => onPick({ bankId, items })}
            picked={picked.bankId === bankId ? picked.items : []}
          />
        </div>
      </div>
    </div>
  );
}

function BankQuestions({
  bankId,
  onPick,
  picked,
}: {
  bankId: string;
  onPick: (items: ItemBankQuestion[]) => void;
  picked: ItemBankQuestion[];
}) {
  const [query, setQuery] = useState('');
  const q = useDebounced(query.trim());
  const [tags, setTags] = useState<string[]>([]);
  const {
    data,
    error,
    fetchNextPage,
    hasNextPage,
    isError,
    isFetchingNextPage,
    isFetchNextPageError,
    isPending,
    refetch,
  } = useItemBankQuestions(bankId, { q, tags });
  const { data: bankTags = [] } = useItemBankTags(bankId);
  const scroller = useRef<HTMLDivElement>(null);
  const [loadingAll, setLoadingAll] = useState(false);
  const items = data?.pages.flatMap((page) => page.items) ?? [];
  const total = data?.pages[0]?.total ?? 0;
  const pickedIds = new Set(picked.map((item) => item.id));
  const allPicked =
    !hasNextPage &&
    items.length > 0 &&
    items.every((item) => pickedIds.has(item.id));

  // A click on a card, with or without keys, picks it or unpicks it: the
  // picker has nothing to open.
  const latest = useRef({ items, onPick, picked });
  latest.current = { items, onPick, picked };
  const pickContext = useMemo<PickContext>(
    () => ({
      active: true,
      busy: false,
      pick: (key) => {
        const { items: shown, onPick: send, picked: now } = latest.current;
        const item = shown.find((current) => current.id === key);
        if (!item) return;
        send(
          now.some((current) => current.id === key)
            ? now.filter((current) => current.id !== key)
            : [...now, item]
        );
      },
    }),
    []
  );
  // Every match, every page loaded first; picks outside the filter stay.
  const toggleAll = async () => {
    if (loadingAll) return;
    if (allPicked) {
      const shown = new Set(items.map((item) => item.id));
      onPick(picked.filter((item) => !shown.has(item.id)));
      return;
    }
    setLoadingAll(true);
    try {
      const all = await collectSelectionPages(data?.pages ?? [], () =>
        fetchNextPage({ throwOnError: true })
      );
      onPick([...picked, ...all.filter((item) => !pickedIds.has(item.id))]);
    } catch {
      userToast({ title: m.files_selection_load_failed(), variant: 'error' });
    } finally {
      setLoadingAll(false);
    }
  };

  let list: ReactNode;
  if (isPending) list = <SkeletonList count={6} rowHeight={52} />;
  else if (isError)
    list = (
      <ErrorState
        className="h-auto py-16"
        errorId={unexpectedErrorId(error)}
        onRetry={() => void refetch()}
        title={m.bank_load_failed()}
        variant="panel"
      />
    );
  else if (items.length === 0)
    list = (
      <p className="t-meta mt-3 text-fg-muted">
        {q || tags.length > 0 ? m.common_no_matches() : m.common_nothing_yet()}
      </p>
    );
  else
    list = (
      <>
        <ItemPick.Provider value={pickContext}>
          <ItemGrid className="@min-[1008px]/items:grid-cols-[repeat(auto-fill,minmax(270px,1fr))] @min-[280px]/items:grid-cols-1 @min-[440px]/items:grid-cols-[repeat(auto-fill,minmax(270px,1fr))]">
            {items.map((item) => (
              <PickerQuestionCard
                item={item}
                key={item.id}
                selected={pickedIds.has(item.id)}
              />
            ))}
          </ItemGrid>
        </ItemPick.Provider>
        <ListEnd
          fetchNextPage={fetchNextPage}
          hasNextPage={hasNextPage}
          isFetchingNextPage={isFetchingNextPage}
          isFetchNextPageError={isFetchNextPageError}
          root={scroller}
        />
      </>
    );

  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        <SearchInput
          aria-label={m.bank_search()}
          onChange={(event) => setQuery(event.target.value)}
          placeholder={m.bank_search()}
          value={query}
          wrapperClassName="h-8 min-w-0 flex-1 sm:max-w-80"
        />
        <FilterPopover
          filters={[
            {
              emptyLabel: m.common_nothing_yet(),
              key: 'tags',
              label: m.common_tags(),
              onToggle: (value) => setTags(toggleValue(tags, value)),
              options: bankTags.map(({ name }) => ({
                label: name,
                value: name,
              })),
              selected: tags,
            },
          ]}
          onResetFilters={() => setTags([])}
        />
        {items.length > 0 && (
          <Button
            aria-pressed={allPicked}
            className="ml-auto"
            disabled={loadingAll}
            onClick={() => void toggleAll()}
            variant="outline"
          >
            {m.bank_select_all({ count: total })}
            {loadingAll && <Spinner className="text-fg-muted" />}
          </Button>
        )}
      </div>
      {/* Its own scroller, filling the dialog's fixed height, so the dialog
          keeps its size across banks and filters. */}
      <div className="mt-3 min-h-60 flex-1 overflow-y-auto" ref={scroller}>
        {list}
      </div>
    </>
  );
}
