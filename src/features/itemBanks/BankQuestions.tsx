import { useQueryClient } from '@tanstack/react-query';
import { lazy, Suspense, useCallback, useState } from 'react';
import {
  deleteItemBankQuestion,
  refreshItemBanks,
  useCopyItemBankQuestions,
  useItemBankQuestions,
  useItemBankTags,
  useSaveItemBankQuestion,
} from '@/api/itemBanks';
import type { ItemBank, ItemBankQuestion } from '@/api/types';
import { ErrorState } from '@/components/app/ErrorState';
import { ItemPick, ItemSkeletonGrid } from '@/components/app/ItemCard';
import { ListEnd } from '@/components/app/ListEnd';
import {
  ListToolbar,
  type SortOption,
  toggleValue,
  useListView,
} from '@/components/app/ListToolbar';
import { PageBody } from '@/components/app/layout';
import { Button } from '@/components/ui/Button';
import { ConfirmDialog, SimpleDialog } from '@/components/ui/Dialog';
import { SkeletonList } from '@/components/ui/feedback';
import { SearchInput } from '@/components/ui/SearchInput';
import { userToast } from '@/components/ui/userToast';
import {
  clearOnBlank,
  SelectionAction,
  SelectionBar,
} from '@/features/files/SelectionBar';
import {
  collectSelectionPages,
  useFileSelection,
} from '@/features/files/useFileSelection';
import { QuestionView } from '@/features/questions/QuestionView';
import { blankQuestion } from '@/features/questions/types';
import { firstExample } from '@/features/quizzes/calculation';
import { m } from '@/i18n';
import { unexpectedErrorId } from '@/lib/errors';
import { leftOutText } from '@/lib/leftOut';
import { PREF_KEYS } from '@/lib/localPrefs';
import { useDebounced } from '@/lib/useDebounced';
import { useLoadingReveal } from '@/lib/useLoadingReveal';
import {
  BankQuestionHeader,
  BankQuestionItems,
  CalculationError,
} from './BankQuestionItems';
import { BankTargetMenu } from './BankTargetMenu';
import { bankName, questionCount } from './bankText';

const QuestionDialog = lazy(() =>
  import('@/features/questions/QuestionDialog').then((module) => ({
    default: module.QuestionDialog,
  }))
);

type Order = 'newest' | 'oldest';

/** A viewer's opened question, a calculated one at its first example. */
function OpenedQuestion({
  question,
}: {
  question: ItemBankQuestion['question'];
}) {
  const shown = firstExample(question);
  return shown ? (
    <QuestionView question={shown} review />
  ) : (
    <CalculationError />
  );
}

/**
 * A bank's questions (Epo 2026-12-03, boards Main, List and Picked): Files'
 * toolbar (Sort, Filter by tag, search, New question for its editors, grid
 * or list), then the questions as Files draws its items. They pick as Files'
 * do; the selection bar copies them to another bank, and for the bank's
 * editors moves or deletes them. A question opens to edit, or for a viewer to
 * read.
 */
export function BankQuestions({ bank }: { bank: ItemBank }) {
  const qc = useQueryClient();
  const canEdit = bank.role !== 'viewer';
  const [view, setView] = useListView(PREF_KEYS.bankQuestionsView);
  const [query, setQuery] = useState('');
  const q = useDebounced(query.trim());
  const [tags, setTags] = useState<string[]>([]);
  const [ascending, setAscending] = useState(false);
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
  } = useItemBankQuestions(bank.id, { ascending, q, tags });
  const { data: bankTags = [] } = useItemBankTags(bank.id);
  const tagNames = bankTags.map((tag) => tag.name);
  const items = data?.pages.flatMap((page) => page.items) ?? [];
  const selection = useFileSelection(
    items,
    (item) => item.id,
    () =>
      collectSelectionPages(data?.pages ?? [], () =>
        fetchNextPage({ throwOnError: true })
      ),
    noop
  );
  const revealRef = useLoadingReveal(isPending);
  const { mutateAsync: save } = useSaveItemBankQuestion();
  const { isPending: copying, mutate: copy } = useCopyItemBankQuestions();
  const [creating, setCreating] = useState(false);
  const [blank, setBlank] = useState(blankQuestion);
  const [opened, setOpened] = useState<ItemBankQuestion | null>(null);
  const [deleting, setDeleting] = useState<ItemBankQuestion[] | null>(null);
  const open = useCallback((item: ItemBankQuestion) => setOpened(item), []);

  const sorts: SortOption<Order>[] = [
    { icon: 'clock', label: m.files_sort_newest(), value: 'newest' },
    { icon: 'clock', label: m.bank_sort_oldest(), value: 'oldest' },
  ];
  const copyTo = (target: ItemBank, move: boolean) => {
    const picked = selection.selected;
    copy(
      {
        bankId: bank.id,
        move,
        questionIds: picked.map((item) => item.id),
        targetBankId: target.id,
      },
      {
        onSuccess: ({ count, droppedAssets }) => {
          selection.clear();
          const text = {
            bank: bankName(target),
            questions: questionCount(count),
          };
          userToast({
            description: leftOutText(droppedAssets),
            title: move ? m.bank_moved(text) : m.bank_copied(text),
          });
        },
      }
    );
  };
  const removeAll = async (targets: ItemBankQuestion[]) => {
    await selection.run(targets, (item) =>
      deleteItemBankQuestion(bank.id, item.id)
    );
    await refreshItemBanks(qc);
  };
  const remove = useCallback(
    (item: ItemBankQuestion) => setDeleting([item]),
    []
  );
  const filtered = !!q || tags.length > 0;
  const search = (className: string) => (
    <SearchInput
      aria-label={m.bank_search()}
      onChange={(event) => setQuery(event.target.value)}
      placeholder={m.bank_search()}
      value={query}
      wrapperClassName={className}
    />
  );
  const working = selection.busy || copying;

  return (
    <>
      <ListToolbar
        action={
          canEdit && (
            <Button
              className="px-2.5 font-bold text-link"
              iconLeft="plus"
              onClick={() => setCreating(true)}
              variant="ghost-hover"
            >
              {m.bank_new_question()}
            </Button>
          )
        }
        // From sm in the toolbar's row; phones keep sort, filter and New
        // question on one row and the search under it (board PhoneList).
        after={search('h-8 w-60 max-sm:hidden')}
        filters={[
          {
            emptyLabel: m.common_nothing_yet(),
            key: 'tags',
            label: m.common_tags(),
            onToggle: (value) => setTags(toggleValue(tags, value)),
            options: tagNames.map((tag) => ({ label: tag, value: tag })),
            selected: tags,
          },
        ]}
        onResetFilters={() => setTags([])}
        onViewChange={setView}
        selection={
          selection.selecting && (
            <SelectionBar
              allSelected={
                !hasNextPage && selection.selected.length === items.length
              }
              busy={working || isFetchingNextPage}
              count={selection.selected.length}
              onClear={selection.clear}
              onSelectAll={() => void selection.selectAll()}
            >
              <BankTargetMenu
                bankId={bank.id}
                disabled={working}
                icon="copy"
                label={m.bank_copy_to()}
                onPick={(target) => copyTo(target, false)}
              />
              {canEdit && (
                <BankTargetMenu
                  bankId={bank.id}
                  disabled={working}
                  icon="arrowRight"
                  label={m.bank_move_to()}
                  onPick={(target) => copyTo(target, true)}
                />
              )}
              {canEdit && (
                <SelectionAction
                  danger
                  disabled={working}
                  icon="trash"
                  label={m.action_delete()}
                  onClick={() => setDeleting(selection.selected)}
                />
              )}
            </SelectionBar>
          )
        }
        sortMenu={{
          ascending,
          hiddenFromMd: view === 'list',
          onSortChange: (value) => setAscending(value === 'oldest'),
          sort: ascending ? 'oldest' : 'newest',
          sorts,
        }}
        view={view}
      />
      {/* Mouse only: the selection bar's clear button is the keyboard way. */}
      <PageBody belowToolbar onClick={clearOnBlank(selection.clear)}>
        {search('mb-3 h-8 w-full sm:hidden')}
        {isPending ? (
          view === 'grid' ? (
            <ItemSkeletonGrid count={8} />
          ) : (
            <SkeletonList className="mt-2" count={6} rowHeight={96} />
          )
        ) : isError ? (
          <ErrorState
            className="h-auto py-20"
            errorId={unexpectedErrorId(error)}
            onRetry={() => void refetch()}
            title={m.bank_load_failed()}
            variant="panel"
          />
        ) : items.length === 0 ? (
          <p className="py-10 text-center text-fg-muted">
            {filtered ? m.common_no_matches() : m.common_nothing_yet()}
          </p>
        ) : (
          <div className="flex flex-col gap-3" ref={revealRef}>
            <ItemPick.Provider value={selection.pickContext}>
              <BankQuestionItems
                header={
                  <BankQuestionHeader
                    sorting={{
                      ascending,
                      ascendingFirst: [],
                      onSortChange: (_, next) => setAscending(next),
                      sort: 'added',
                    }}
                  />
                }
                isSelected={selection.isSelected}
                items={items}
                onDelete={canEdit ? remove : undefined}
                onOpen={open}
                view={view}
              />
            </ItemPick.Provider>
            <ListEnd
              fetchNextPage={fetchNextPage}
              hasNextPage={hasNextPage}
              isFetchingNextPage={isFetchingNextPage}
              isFetchNextPageError={isFetchNextPageError}
            />
          </div>
        )}
      </PageBody>
      {/* The question editor loads only when its dialog opens (Epo 2026-11-16). */}
      {creating && (
        <Suspense fallback={null}>
          <QuestionDialog
            bankId={bank.id}
            onClose={() => {
              setCreating(false);
              setBlank(blankQuestion());
            }}
            onSave={(question, tagged) =>
              save({ bankId: bank.id, question, tags: tagged }).then(
                () => undefined
              )
            }
            open
            question={blank}
            tags={{ catalog: tagNames, initial: [] }}
          />
        </Suspense>
      )}
      {opened && canEdit && (
        <Suspense fallback={null}>
          <QuestionDialog
            bankId={bank.id}
            onClose={() => setOpened(null)}
            onSave={(question, tagged) =>
              save({
                bankId: bank.id,
                id: opened.id,
                question,
                tags: tagged,
              }).then(() => undefined)
            }
            open
            question={opened.question}
            tags={{ catalog: tagNames, initial: opened.tags }}
          />
        </Suspense>
      )}
      {/* A viewer reads the question, keys and all, as the bank shows it. */}
      <SimpleDialog
        onClose={() => setOpened(null)}
        open={!!opened && !canEdit}
        title={m.editor_export_question()}
      >
        {opened && <OpenedQuestion question={opened.question} />}
      </SimpleDialog>
      <ConfirmDialog
        body={
          deleting?.length === 1
            ? m.bank_delete_body()
            : m.bank_delete_questions_body()
        }
        confirmLabel={m.action_delete()}
        onClose={() => setDeleting(null)}
        onConfirm={() => {
          if (deleting) void removeAll(deleting);
        }}
        open={!!deleting}
        title={
          deleting?.length === 1
            ? m.quiz_delete_question()
            : m.bank_delete_questions_title({
                questions: questionCount(deleting?.length ?? 0),
              })
        }
      />
    </>
  );
}

const noop = () => {};
