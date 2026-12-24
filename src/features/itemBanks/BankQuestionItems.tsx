import { memo, type ReactNode, useLayoutEffect, useRef, useState } from 'react';
import type { ItemBankQuestion } from '@/api/types';
import { ItemCard, ItemGrid, PickOverlay } from '@/components/app/ItemCard';
import type { ListView } from '@/components/app/ListToolbar';
import {
  ariaSort,
  type ColumnSort,
  SortHeader,
  sortDirection,
} from '@/components/app/SortHeader';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Icon } from '@/components/ui/Icon';
import { Menu } from '@/components/ui/Menu';
import { answerKind, kindIcons } from '@/features/questions/editorFields';
import { FullPrompt, questionLine } from '@/features/questions/QuestionPrompt';

import {
  type LearnerQuestion,
  type Question,
  questionMarks,
} from '@/features/questions/types';
import { firstExample } from '@/features/quizzes/calculation';
import { questionSummary } from '@/features/quizzes/QuizSplit';
import { dayMonth } from '@/features/study/assignments/assignmentText';
import { m } from '@/i18n';
import { cn } from '@/lib/cn';
import { useNear } from '@/lib/useNear';
import { markCount } from './bankText';

/** The answer type's icon (its first part's), at a file glyph's size. */
function TypeIcon({ question }: { question: ItemBankQuestion['question'] }) {
  const first = question.parts[0];
  return (
    <Icon
      className="size-4.5 shrink-0 -translate-y-px text-fg-muted"
      name={first ? kindIcons[answerKind(first.answer)] : 'quiz'}
    />
  );
}

/** The question whole, after its number in the bank, indented beside it as a
 * quiz's is (Epo 2026-12-23, "like normal quiz"). */
function NumberedPrompt({
  number,
  question,
}: {
  number?: number;
  question: Question | LearnerQuestion;
}) {
  return (
    <div className="flex items-start gap-2">
      <span className="shrink-0 font-semibold leading-relaxed">{number}.</span>
      <div className="min-w-0 flex-1">
        <FullPrompt question={question} />
      </div>
    </div>
  );
}

/** A page of the preview: white, shadowed, cut at the panel's foot. */
function PreviewPage({
  children,
  className,
}: {
  children?: ReactNode;
  className: string;
}) {
  return (
    <div
      className={cn(
        'absolute -bottom-2.5 overflow-hidden rounded-t-lg bg-(--surface-card-bg) shadow-[0_1px_2px_#00000014,0_2px_8px_#0000000f] dark:shadow-[0_1px_2px_#0008,0_2px_10px_#0006]',
        className
      )}
    >
      {children}
    </div>
  );
}

/**
 * A grid card's picture (Epo 2026-12-03, board Main): the prompt drawn
 * on a 400px page scaled to the card as a note's preview
 * is, and cut where the panel ends. `stacked` lays two pages behind it, up
 * and to the right, for a whole bank (Explore's bank cards, board Gallery),
 * whose front page is blank while it holds no question.
 * It draws once the card comes near the screen, so a page of fifty draws only
 * what is seen. `className` sizes it where it is no card's, and a smaller
 * `--frame` there lays the question out narrower, so a small tile (a public
 * bank's More from) still shows words.
 */
export const QuestionPreview = memo(function QuestionPreview({
  className,
  number,
  question,
  stacked = false,
  plain = false,
}: {
  className?: string;
  /** `plain` only: the question's number in the bank. */
  number?: number;
  question?: Question | LearnerQuestion;
  stacked?: boolean;
  plain?: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const near = useNear(ref, '400px');
  const [seen, setSeen] = useState(false);
  if (near && !seen) setSeen(true);
  return (
    <div
      aria-hidden
      className={cn(
        '@container relative aspect-[16/11] shrink-0 overflow-hidden rounded-[calc(var(--radius-tile)-1px)] bg-(--surface-canvas)',
        className
      )}
      ref={ref}
    >
      {seen && (
        <div className="pointer-events-none absolute top-0 left-0 h-[calc(var(--frame,400px)*11/16)] w-[var(--frame,400px)] origin-top-left [transform:scale(tan(atan2(100cqw,var(--frame,400px))))]">
          {stacked && (
            <>
              <PreviewPage className="top-[10px] right-[12px] left-[44px] opacity-55" />
              <PreviewPage className="top-[17px] right-[23px] left-[33px] opacity-80" />
            </>
          )}
          {plain && question ? (
            <NumberedPrompt number={number} question={question} />
          ) : (
            <PreviewPage
              className={cn(
                'px-5 py-4.5',
                stacked
                  ? 'top-[24px] right-[34px] left-[22px]'
                  : 'inset-x-[22px] top-[22px]'
              )}
            >
              {question && <FullPrompt question={question} />}
            </PreviewPage>
          )}
        </div>
      )}
    </div>
  );
});

/** A question's ⋮ for the bank's editors: Edit, Delete. */
function ItemMenu({
  item,
  onDelete,
  onOpen,
}: {
  item: ItemBankQuestion;
  onDelete: (item: ItemBankQuestion) => void;
  onOpen: (item: ItemBankQuestion) => void;
}) {
  return (
    <Menu
      items={[
        { icon: 'pencil', label: m.action_edit(), onClick: () => onOpen(item) },
        {
          danger: true,
          icon: 'trash',
          label: m.action_delete(),
          onClick: () => onDelete(item),
        },
      ]}
    />
  );
}

/** What a grid card and a list row take. Every prop stays the same object
 * across a pick, so a pick re-renders only the items it changes. */
interface ItemProps {
  item: ItemBankQuestion;
  /** The bank's editors' Delete; without it the item has no ⋮. */
  onDelete?: (item: ItemBankQuestion) => void;
  onOpen: (item: ItemBankQuestion) => void;
  selected: boolean;
}

/** In place of a calculated question whose template the app cannot compute,
 * never its stored example (Epo 2026-12-21, "Show the error"): plain text in
 * its list, in the card's own words ("Own card message"). */
export function CalculationError() {
  return <p className="text-sm text-tint-error-fg">{m.calc_cannot_show()}</p>;
}

/** A bank question's title: a calculated one that cannot be computed is
 * named by its kind. */
const shownTitle = (shown: Question | LearnerQuestion | null) =>
  shown ? questionSummary(shown) : m.calc_title();

/** The picker already names the bank. Leave the card for the prompt and
 * a single line of tags and marks, with the same selection as the grid. */
export const PickerQuestionCard = memo(function PickerQuestionCard({
  item,
  selected,
}: Pick<ItemProps, 'item' | 'selected'>) {
  const shown = firstExample(item.question);
  const question = shown ?? item.question;
  const title = shownTitle(shown);
  const info = [
    item.tags.join(', '),
    question.parts.length > 1
      ? m.prompt_parts({ count: question.parts.length })
      : null,
    markCount(questionMarks(question)),
  ]
    .filter(Boolean)
    .join(' · ');
  return (
    <Card
      border="solid"
      className={cn(
        'relative min-w-0 gap-2 p-2.5',
        selected &&
          'border-action-accent bg-tint-accent-1 hover:bg-tint-accent-1'
      )}
      data-item
    >
      <PickOverlay
        label={m.files_select_item({
          name:
            title === m.quiz_row_figure()
              ? questionLine(question) + ' · ' + info
              : title,
        })}
        pickKey={item.id}
        selected={selected}
      />
      {shown ? (
        <QuestionPreview
          className="aspect-[16/9] rounded-none bg-transparent [--frame:320px] [&_img]:max-h-40 [&_img]:object-contain [&_td]:py-1 [&_th]:py-1"
          number={item.number}
          plain
          question={shown}
        />
      ) : (
        <div className="aspect-[16/9]">
          <CalculationError />
        </div>
      )}
      <div className="t-meta flex items-center gap-1.5 text-fg-muted">
        <TypeIcon question={question} />
        <span className="min-w-0 flex-1 truncate">{info}</span>
        {selected && (
          <Icon
            className="shrink-0 text-action-accent"
            name="check"
            size={16}
          />
        )}
      </div>
    </Card>
  );
});

/** A bank question in the grid: its picture, its number and first words (Epo
 * 2026-12-23, in place of the answer type's icon), then its tags and marks
 * (marks alone on phones). */
export const BankQuestionCard = memo(function BankQuestionCard({
  item,
  onDelete,
  onOpen,
  selected,
}: ItemProps) {
  const shown = firstExample(item.question);
  return (
    <ItemCard
      actions={
        onDelete && <ItemMenu item={item} onDelete={onDelete} onOpen={onOpen} />
      }
      icon={
        <span className="shrink-0 font-semibold @min-[200px]:text-[14.5px] text-[13.5px] leading-tight">
          {item.number}.
        </span>
      }
      meta={markCount(questionMarks(item.question))}
      onOpen={() => onOpen(item)}
      pickKey={item.id}
      preview={
        shown ? <QuestionPreview question={shown} /> : <CalculationError />
      }
      selected={selected}
      title={shownTitle(shown)}
      twoLineTitle
      view="grid"
      workspace={item.tags.join(', ') || undefined}
    />
  );
});

/** The list's header, in ItemList's style; Added sorts it. Its columns from
 * md, as every row's: question, marks, tags, added, actions. */
export function BankQuestionHeader({
  sorting,
}: {
  sorting: ColumnSort<'added'>;
}) {
  return (
    <div className="t-meta hidden border-divider border-b py-1.5 font-semibold text-fg-muted md:grid md:grid-cols-[minmax(0,1fr)_80px_minmax(140px,220px)_96px_40px] md:items-center md:gap-3">
      <div>{m.editor_export_question()}</div>
      <div>{m.question_ui_part_marks()}</div>
      <div>{m.common_tags()}</div>
      <div
        aria-sort={ariaSort(sortDirection(sorting, 'added'))}
        className="min-w-0"
        role="columnheader"
      >
        <SortHeader label={m.common_added()} sorting={sorting} value="added" />
      </div>
      <div />
    </div>
  );
}

/**
 * A bank question in the list (Epo 2026-12-03, board List): the question
 * drawn whole up to 240px, a fade and Show all past that; then its marks,
 * tags and when it was added. Phones put the facts under it. It picks and
 * opens as a Files row does. The question draws once the row comes near the
 * screen, so Select all over a whole bank draws only what is seen.
 */
export const BankQuestionRow = memo(function BankQuestionRow({
  item,
  onDelete,
  onOpen,
  selected,
}: ItemProps) {
  const ref = useRef<HTMLDivElement>(null);
  const near = useNear(ref, '600px');
  const [seen, setSeen] = useState(false);
  if (near && !seen) setSeen(true);
  const marks = questionMarks(item.question);
  const tags = item.tags.join(', ');
  return (
    <div
      className={cn(
        'relative grid grid-cols-[minmax(0,1fr)_auto] items-start gap-x-2 border-divider border-b py-3 text-sm hover:bg-surface-hover-bg md:grid-cols-[minmax(0,1fr)_80px_minmax(140px,220px)_96px_40px] md:gap-3',
        selected &&
          'bg-tint-accent-1/60 frosted:bg-solid-accent-1/25 frosted:hover:bg-solid-accent-1/25 hover:bg-tint-accent-1/60'
      )}
      data-item
      ref={ref}
    >
      <PickOverlay
        label={m.files_select_item({
          name: shownTitle(firstExample(item.question)),
        })}
        onOpen={() => onOpen(item)}
        pickKey={item.id}
        selected={selected}
      />
      <div className="flex min-w-0 flex-col gap-1.5 md:contents">
        {/* Until then a question-sized space, so the scrollbar holds. */}
        {seen ? <CappedQuestion item={item} /> : <div className="h-40" />}
        <p className="t-meta text-fg-muted md:hidden">
          {[markCount(marks), tags, dayMonth(item.createdAt)]
            .filter(Boolean)
            .join(' · ')}
        </p>
        <p className="max-md:hidden">{marks}</p>
        <div className="flex flex-wrap gap-1 max-md:hidden">
          {item.tags.map((tag) => (
            <Badge className="font-medium" key={tag} size="sm" tone="page">
              {tag}
            </Badge>
          ))}
        </div>
        <p className="text-fg-muted max-md:hidden">
          {dayMonth(item.createdAt)}
        </p>
      </div>
      <div className="relative z-10 -my-1 flex justify-self-end">
        {onDelete && (
          <ItemMenu item={item} onDelete={onDelete} onOpen={onOpen} />
        )}
      </div>
    </div>
  );
});

/** The question up to 240px; past that a fade and Show all, which opens it
 * whole (and Show less again). */
function CappedQuestion({ item }: { item: ItemBankQuestion }) {
  const shown = firstExample(item.question);
  const ref = useRef<HTMLDivElement>(null);
  const [over, setOver] = useState(false);
  const [open, setOpen] = useState(false);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const measure = () =>
      setOver(element.scrollHeight > element.clientHeight + 1);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return (
    <div className="min-w-0">
      <div
        className={cn(
          'min-w-0',
          !open && 'max-h-60 overflow-hidden',
          !open &&
            over &&
            '[mask-image:linear-gradient(to_bottom,#000_calc(100%-56px),transparent)]'
        )}
        ref={ref}
      >
        {shown ? (
          <NumberedPrompt number={item.number} question={shown} />
        ) : (
          <CalculationError />
        )}
      </div>
      {(over || open) && (
        <Button
          className="relative z-20 mt-1.5"
          iconRight={open ? 'chevronUp' : 'chevronDown'}
          onClick={() => setOpen(!open)}
          size="sm"
          variant="outline"
        >
          {open ? m.bank_show_less() : m.bank_show_all()}
        </Button>
      )}
    </div>
  );
}

/** A bank's questions in its grid or list. */
export function BankQuestionItems({
  header,
  isSelected,
  items,
  onDelete,
  onOpen,
  view,
}: {
  /** The list's header row. */
  header: ReactNode;
  isSelected: (item: ItemBankQuestion) => boolean;
  items: ItemBankQuestion[];
  /** Stable, as `onOpen`: see ItemProps. */
  onDelete?: (item: ItemBankQuestion) => void;
  onOpen: (item: ItemBankQuestion) => void;
  view: ListView;
}) {
  if (view === 'list')
    return (
      <div>
        {header}
        {items.map((item) => (
          <BankQuestionRow
            item={item}
            key={item.id}
            onDelete={onDelete}
            onOpen={onOpen}
            selected={isSelected(item)}
          />
        ))}
      </div>
    );
  return (
    <ItemGrid>
      {items.map((item) => (
        <BankQuestionCard
          item={item}
          key={item.id}
          onDelete={onDelete}
          onOpen={onOpen}
          selected={isSelected(item)}
        />
      ))}
    </ItemGrid>
  );
}
