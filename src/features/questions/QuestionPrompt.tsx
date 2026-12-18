import { type ReactNode, useRef, useState } from 'react';
import { Accordion } from '@/components/ui/Accordion';
import { m } from '@/i18n';
import { cn } from '@/lib/cn';
import { useNear } from '@/lib/useNear';
import { isLonePart, questionItems } from './groups';
import { QuestionBlockView } from './QuestionView';
import { TextView } from './TextView';
import type { Question, QuestionBlock, QuestionPart } from './types';

// The same projection works on learner, graded and bank questions. Never
// render a part's answer or explanation in a preview.
export type Prompt = Pick<Question, 'stem' | 'labels' | 'groups'> & {
  parts: Pick<QuestionPart, 'id' | 'group' | 'blocks'>[];
};

// Like StudyQuestion.question, the API describes editor JSON as a map.
export function previewOf(row: { preview?: Record<string, unknown> }) {
  return row.preview as Prompt | undefined;
}

function sections(q: Prompt) {
  const rows: { blocks: QuestionBlock[]; label?: string; nested?: boolean }[] =
    [{ blocks: q.stem }];
  for (const item of questionItems(q)) {
    if (item.kind === 'part') {
      rows.push({
        blocks: item.part.blocks,
        label: isLonePart(q) ? undefined : item.label,
      });
    } else {
      rows.push({ blocks: item.group.blocks, label: item.label });
      for (const sub of item.parts)
        rows.push({ blocks: sub.part.blocks, label: sub.label, nested: true });
    }
  }
  return rows;
}

function visible(block: QuestionBlock) {
  if (block.type === 'text') return !!block.text.trim();
  return block.type !== 'canvas' || 'board' in block;
}

export function promptSummary(q: Prompt) {
  const blocks = sections(q)
    .flatMap((row) => row.blocks)
    .filter(visible);
  const text = blocks.find((b) => b.type === 'text')?.text;
  const figure = blocks.find((b) => b.type !== 'text');
  return { figure, text };
}

/** A plain label for controls without room for a thumbnail. */
export function questionLine(q?: Prompt) {
  if (!q) return '';
  const { text, figure } = promptSummary(q);
  return (
    text ??
    ((figure && 'description' in figure && figure.description) ||
      m.quiz_row_figure())
  );
}

export function FullPrompt({ question }: { question: Prompt }) {
  const rows = sections(question);
  if (!rows.some((row) => row.blocks.some(visible)))
    return <span>{m.editor_export_question()}</span>;
  return (
    <div className="wrap-anywhere flex min-w-0 flex-col gap-2 text-left font-normal">
      {rows.map(
        ({ blocks, label, nested }, i) =>
          blocks.some(visible) && (
            <div
              className={cn('flex items-start gap-2', nested && 'pl-6')}
              key={i}
            >
              {label && (
                <span className="font-semibold leading-relaxed">{label}</span>
              )}
              <div className="flex min-w-0 flex-1 flex-col gap-2">
                {blocks.map(
                  (block, j) =>
                    visible(block) && (
                      <QuestionBlockView block={block} key={j} />
                    )
                )}
              </div>
            </div>
          )
      )}
    </div>
  );
}

function Thumbnail({
  block,
  large,
  inline,
}: {
  block: QuestionBlock;
  large: boolean;
  inline: boolean;
}) {
  const ref = useRef<HTMLSpanElement>(null);
  const near = useNear(ref, '400px');
  const picture = block.type === 'image' || block.type === 'canvas';
  return (
    <span
      className={cn(
        '@container pointer-events-none relative block shrink-0 overflow-hidden rounded-md bg-surface-hover-bg [&_figcaption]:hidden',
        large
          ? 'aspect-2/1 w-32 max-w-[48%] sm:w-36'
          : 'aspect-2/1 w-20 max-w-[40%] sm:w-28',
        inline && large && 'w-40 max-w-full',
        inline && 'sm:w-[292px] sm:max-w-full'
      )}
      inert
      ref={ref}
    >
      {near && (
        <span
          className={cn(
            'absolute inset-0 block',
            picture
              ? 'flex items-center justify-center [&_img]:max-h-[50cqw] [&_img]:object-contain'
              : 'w-[440px] origin-top-left text-sm [transform:scale(tan(atan2(100cqw,440px)))]'
          )}
        >
          <QuestionBlockView block={block} />
        </span>
      )}
    </span>
  );
}

/** The caption (source, date, etc.) stays with the text even when there is
 * only a diagram. A plain-text API summary is for restricted rows only. */
export function PromptSummary({
  question,
  fallback,
  children,
  prefix,
  inline = false,
  expanded = false,
}: {
  question?: Prompt;
  fallback?: string;
  children?: ReactNode;
  prefix?: ReactNode;
  inline?: boolean;
  expanded?: boolean;
}) {
  const { text, figure } = question
    ? promptSummary(question)
    : { figure: undefined, text: fallback };
  return (
    <span
      className={cn(
        'flex min-w-0 flex-1 items-center gap-2.5',
        inline && 'sm:flex-col sm:items-start'
      )}
    >
      <span
        className={cn(
          'flex min-w-0 flex-1 flex-col items-start gap-1',
          !text && figure && !children && !prefix && 'sr-only'
        )}
      >
        {(text || prefix || !figure) && (
          <span
            className={cn(
              'wrap-anywhere line-clamp-2 max-w-full font-semibold',
              expanded && 'sr-only',
              inline && 'line-clamp-3 font-medium'
            )}
          >
            {prefix}
            {text ? (
              <TextView marks text={text} />
            ) : (
              !figure && m.editor_export_question()
            )}
          </span>
        )}
        {!text && figure && (
          <span className="sr-only">
            {('description' in figure && figure.description) ||
              m.quiz_row_figure()}
          </span>
        )}
        {children}
      </span>
      {figure && !expanded && (
        <Thumbnail block={figure} inline={inline} large={!text} />
      )}
    </span>
  );
}

export function ExpandablePrompt({
  question,
  fallback,
  children,
  leading,
  trailing,
}: {
  question?: Prompt;
  fallback?: string;
  children?: ReactNode;
  leading?: ReactNode;
  trailing?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const label = (
    <>
      {leading}
      <PromptSummary expanded={open} fallback={fallback} question={question}>
        {children}
      </PromptSummary>
      {trailing}
    </>
  );
  if (!question)
    return <div className="flex items-center gap-2 py-2">{label}</div>;
  return (
    <Accordion
      className="mx-0 w-full gap-2 px-0 py-2 [&>svg]:order-last"
      label={label}
      onToggle={() => setOpen(!open)}
      open={open}
    >
      {open && (
        <div className="pb-3">
          <FullPrompt question={question} />
        </div>
      )}
    </Accordion>
  );
}
