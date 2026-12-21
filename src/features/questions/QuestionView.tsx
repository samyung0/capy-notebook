import { Fragment, type ReactNode } from 'react';
import { CategoryChart } from '@/components/charts/CategoryChart';
import { PlotChart } from '@/components/charts/PlotChart';
import { Icon } from '@/components/ui/Icon';
import { CardFilm } from '@/features/flashcards/CardFilm';
import {
  OpenModelButton,
  RemovedMedia,
  useResolvedAsset,
} from '@/features/materials/MediaAssetView';
import { m } from '@/i18n';
import { cn } from '@/lib/cn';
import { ChoiceMarker } from './ChoiceMarker';
import { GraphView } from './GraphView';
import { isLonePart, questionItems } from './groups';
import { MatchingGrid } from './MatchingGrid';
import { hasSample, SampleView } from './SampleBlock';
import { TextView } from './TextView';

export { TextView } from './TextView';

import {
  type CodingPrompt,
  codingLanguageNames,
  type ImageBlock,
  isAuthoredPart,
  type LearnerPart,
  type LearnerQuestion,
  modelMarked,
  multipleAnswers,
  type Question,
  type QuestionBlock,
  type QuestionPart,
  questionMarks,
  shownOptions,
} from './types';

export type BlockSection = {
  groupId?: string;
  partId?: string;
  solution?: boolean;
};

// Accepted answers are often bare LaTeX such as `-2\sqrt{5}`.
const LATEX_COMMAND = /\\[a-zA-Z]/;

export function QuestionBlockView({ block }: { block: QuestionBlock }) {
  switch (block.type) {
    case 'text':
      return (
        <div className="leading-relaxed">
          <TextView marks text={block.text} />
        </div>
      );
    case 'chart':
      return <CategoryChart data={block} />;
    case 'plot':
      return <PlotChart data={block} />;
    case 'table':
      return (
        <div className="overflow-x-auto">
          <table className="w-full border-collapse">
            {block.header && (
              <thead>
                <tr>
                  {block.rows[0]?.map((cell, i) => (
                    <th
                      className="border border-line bg-surface-hover-bg px-3 py-2 text-left"
                      key={i}
                    >
                      <TextView marks text={cell} />
                    </th>
                  ))}
                </tr>
              </thead>
            )}
            <tbody>
              {block.rows.slice(block.header ? 1 : 0).map((row, i) => (
                <tr key={i}>
                  {row.map((cell, j) => (
                    <td className="border border-line px-3 py-2" key={j}>
                      <TextView marks text={cell} />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    case 'graph':
      // At most as wide as an image figure.
      return (
        <figure className="mx-auto w-fit max-w-[min(100%,36rem)]">
          <GraphView block={block} />
        </figure>
      );
    case 'film':
      return (
        <CardFilm className="mx-auto w-full max-w-xl" fileId={block.fileId} />
      );
    case 'image':
      if ('assetId' in block.image)
        return <AssetFigure assetId={block.image.assetId} block={block} />;
      return <Figure block={block} src={block.image.url} />;
    // A drawn canvas as its picture; an empty one shows nothing yet.
    case 'canvas':
      return 'board' in block ? <CanvasPicture image={block.image} /> : null;
  }
}

/** A drawn canvas's picture, an editor asset resolved as an image's, as wide
 * as an image block may be (`className` may widen it): the canvas's 16:10
 * area, on white. */
export function CanvasPicture({
  className,
  image,
}: {
  className?: string;
  image: string;
}) {
  const [asset, , onImageError] = useResolvedAsset(image);
  if (asset.status === 'error' && asset.kind === 'removed')
    return <RemovedMedia className="mx-auto w-fit max-w-full" />;
  return (
    <figure className={cn('mx-auto w-full max-w-[min(100%,36rem)]', className)}>
      <img
        alt={m.question_ui_canvas()}
        className="block aspect-[8/5] w-full border border-line bg-white"
        onError={onImageError}
        src={asset.status === 'ready' ? asset.url : undefined}
      />
    </figure>
  );
}

/** Quiz images are private editor assets; the signed URL is resolved per
 * render, or comes from AssetUrlContext on shared pages and in the editor. */
function AssetFigure({
  assetId,
  block,
}: {
  assetId: string;
  block: ImageBlock;
}) {
  const [asset, , onImageError] = useResolvedAsset(assetId);
  if (asset.status === 'error' && asset.kind === 'removed')
    return <RemovedMedia className="mx-auto w-fit max-w-full" />;
  return (
    <Figure
      block={block}
      onError={onImageError}
      src={asset.status === 'ready' ? asset.url : undefined}
    />
  );
}

function Figure({
  block,
  onError,
  src,
}: {
  block: ImageBlock;
  onError?: () => void;
  src: string | undefined;
}) {
  // The stored size is the image's own pixels: shown at most that wide and at
  // most a little wider than a chart (max-w-md), so a large upload or a 2x
  // screenshot does not fill the question.
  return (
    <figure className="mx-auto w-fit max-w-[min(100%,36rem)]">
      <img
        alt={block.description ?? ''}
        className="h-auto max-w-full"
        height={block.height}
        onError={onError}
        src={src}
        width={block.width}
      />
      <OpenModelButton
        assetId={'assetId' in block.image ? block.image.assetId : undefined}
        still={src}
      />
      {block.attribution && (
        <figcaption className="mt-1 text-fg-muted text-xs">
          {block.attribution}
        </figcaption>
      )}
    </figure>
  );
}
export const BlockView = QuestionBlockView;

export function AnswerView({
  part,
  order,
}: {
  part: QuestionPart;
  order?: number[];
}) {
  const answer = part.answer;
  if (answer.type === 'coding')
    return part.itemResults
      ? m.question_coding_passed({
          count: part.itemResults.filter(Boolean).length,
          total: part.itemResults.length,
        })
      : codingLanguageNames[answer.language];
  if (answer.type === 'boolean')
    return (
      <span>
        {answer.correct ? m.question_ui_true() : m.question_ui_false()}
      </span>
    );
  if (answer.type === 'mcq')
    return (
      <ol className="grid gap-1">
        {shownOptions({ ...answer, order }).map(
          ({ index, text }, i) =>
            answer.correct.includes(index) && (
              <li className="flex gap-3" key={i}>
                <span className="text-fg-muted">
                  {String.fromCharCode(65 + i)}.
                </span>
                <TextView text={text} />
              </li>
            )
        )}
      </ol>
    );
  if (answer.type === 'short' || answer.type === 'open') {
    const unit =
      answer.type === 'short' && answer.unit
        ? answer.unit === '°'
          ? '°'
          : ` ${answer.unit}`
        : '';
    // Every accepted answer carries its unit.
    return (
      <TextView
        text={answer.accepted
          .map(
            (text) =>
              (!text.includes('$') && LATEX_COMMAND.test(text)
                ? `$${text}$`
                : text) + unit
          )
          .join('; ')}
      />
    );
  }
  if (answer.type === 'gaps')
    return (
      <ol className="grid gap-1">
        {answer.accepted.map((accepted, i) => (
          <li className="flex gap-3" key={i}>
            <span className="text-fg-muted">({i + 1})</span>
            <TextView text={accepted.join(' / ')} />
          </li>
        ))}
      </ol>
    );
  if (answer.type === 'ordering')
    return (
      <ol className="list-inside list-decimal">
        {answer.items.map((item, i) => (
          <li key={i}>
            <TextView text={item} />
          </li>
        ))}
      </ol>
    );
  if (answer.type === 'matching')
    return (
      <ul>
        {answer.pairs.map((pair, i) => (
          <li key={i}>
            <TextView text={pair.left} /> →{' '}
            <TextView text={answer.options[pair.right] ?? ''} />
          </li>
        ))}
      </ul>
    );
}

/** The authored answer, without scoring or changing the learner's inputs. */
export function PartAnswerKey({
  part,
  order,
  solution,
}: {
  part: QuestionPart;
  order?: number[];
  solution: ReactNode;
}) {
  return (
    <div className="min-w-0 space-y-1 text-fg-secondary text-sm">
      {/* Long answers and drawings have a marking scheme and optional sample. */}
      {!modelMarked(part.answer.type) && (
        <>
          <h4 className="font-content-heading text-fg-muted text-xs">
            {m.question_ui_answer()}
          </h4>
          <div>
            <AnswerView order={order} part={part} />
          </div>
        </>
      )}
      {part.markscheme && (
        <>
          <h4 className="pt-2 font-content-heading text-fg-muted text-xs">
            {m.question_ui_marking_scheme()}
          </h4>
          <ul className="space-y-1">
            {part.markscheme.map((item, i) => (
              <li className="flex items-baseline gap-4" key={i}>
                <TextView className="min-w-0 flex-1" marks text={item.text} />
                <span className="shrink-0 text-fg-muted text-sm">
                  [{item.marks}]
                </span>
              </li>
            ))}
          </ul>
        </>
      )}
      {hasSample(part) && (
        <>
          <h4 className="pt-2 font-content-heading text-fg-muted text-xs">
            {m.question_ui_sample_answer_heading()}
          </h4>
          <div>
            <SampleView part={part} />
          </div>
        </>
      )}
      {part.solution.length > 0 && (
        <details open>
          <summary className="cursor-pointer pt-2 font-content-heading">
            {m.question_ui_worked_solution()}
          </summary>
          <div className="mt-2 space-y-3">{solution}</div>
        </details>
      )}
    </div>
  );
}

export const optionLetter = (index: number) => String.fromCharCode(65 + index);

/** Paper questions set options two by two (A B / C D) once the answer area is
 * wide enough; split questions keep one column beside their passage. */
export const optionColumns = (question: Question | LearnerQuestion) =>
  question.layout === 'paper';

/** The label column of answer keys: a letter or number in a small square. */
export function OptionKey({
  className,
  children,
}: {
  className?: string;
  children?: ReactNode;
}) {
  return (
    <span
      className={cn(
        'grid size-5.5 shrink-0 place-items-center rounded-md font-content-strong text-[0.8rem] text-fg-muted leading-none',
        className
      )}
    >
      {children}
    </span>
  );
}

/** A row's tag at its end: Correct in green, or a quiz's verdict on a pick
 * (Wrong in red, the Correct answer it missed in green). */
export function CorrectTag({
  className,
  label = m.question_ui_status_correct(),
  wrong,
}: {
  className?: string;
  label?: string;
  wrong?: boolean;
}) {
  return (
    <span
      className={cn(
        'shrink-0 whitespace-nowrap font-content-strong text-[12.5px]',
        wrong ? 'text-tint-error-fg' : 'text-tint-success-fg',
        className
      )}
    >
      {label}
    </span>
  );
}

/** Choice rows stack as the editor's; paper questions set them two by two. */
export const choiceRowsClass = (twoColumns = false) =>
  cn('grid', twoColumns && '@xl:grid-cols-2 @xl:gap-x-6');

/** The public part of the prompt, including in an author's read-only preview. */
export function CodingPreview({ answer }: { answer: CodingPrompt }) {
  const value = (text: string) => (
    <pre className="min-w-0 overflow-x-auto whitespace-pre rounded-card bg-page px-3 py-2 font-mono text-sm">
      {text || '""'}
    </pre>
  );
  return (
    <div className="@container grid min-w-0 gap-3">
      <div className="grid min-w-0 gap-1">
        <span className="t-label">{codingLanguageNames[answer.language]}</span>
        {answer.starter && value(answer.starter)}
      </div>
      {answer.samples.map((sample, i) => (
        <div className="grid min-w-0 gap-1" key={i}>
          <h4 className="font-semibold text-sm">
            {m.question_coding_sample({ number: i + 1 })}
          </h4>
          <div className="grid min-w-0 @min-[28rem]:grid-cols-2 gap-2">
            <div className="min-w-0">
              <span className="t-meta text-fg-muted">
                {m.question_coding_input()}
              </span>
              {value(sample.input)}
            </div>
            <div className="min-w-0">
              <span className="t-meta text-fg-muted">
                {m.question_coding_expected()}
              </span>
              {value(sample.expected)}
            </div>
          </div>
        </div>
      ))}
    </div>
  );
}

// Answer areas span the text and marks columns of a part row.
function Choices({
  part,
  twoColumns,
}: {
  part: QuestionPart | LearnerPart;
  twoColumns: boolean;
}) {
  const answer = part.answer;
  if (answer.type === 'coding')
    return (
      <div className="col-[2/-1] min-w-0">
        <CodingPreview answer={answer} />
      </div>
    );
  if (answer.type === 'mcq')
    return (
      <div className="@container col-[2/-1] min-w-0">
        {multipleAnswers(answer) && (
          <p className="mb-2 text-fg-muted text-sm">
            {m.question_ui_multiple_answers()}
          </p>
        )}
        <ol className={choiceRowsClass(twoColumns)}>
          {shownOptions(answer).map(({ index, text }) => (
            <li className="flex min-h-11 items-center gap-3" key={index}>
              <ChoiceMarker
                checked={false}
                multiple={multipleAnswers(answer)}
              />
              <TextView className="min-w-0 flex-1 px-0.5" text={text} />
            </li>
          ))}
        </ol>
      </div>
    );
  if (answer.type === 'matching')
    return (
      <MatchingGrid
        className="col-[2/-1] min-w-0"
        columns={answer.options}
        label={m.question_ui_matching()}
        rows={
          'left' in answer ? answer.left : answer.pairs.map((pair) => pair.left)
        }
      />
    );
  if (answer.type === 'ordering')
    return (
      <ol className="col-[2/-1] min-w-0">
        {answer.items.map((text, i) => (
          <li className="flex min-h-11 items-center gap-3" key={i}>
            <span className="w-4.5 shrink-0">{i + 1}.</span>
            <TextView className="min-w-0 flex-1 px-0.5" text={text} />
          </li>
        ))}
      </ol>
    );
  return null;
}

/** "1 mark", "3 marks". */
export const marksText = (count: number) =>
  count === 1 ? m.question_ui_one_mark() : m.question_ui_marks({ count });

/** A number or part label. Each stacks the question's other labels unseen,
 * so the label column is as wide as the widest and every text beside one
 * starts at the same x; no labels at all leave the column (and gap) empty. A
 * sub-part's label sits 16px in on larger screens, so (i) and (ii) read as
 * belonging to (b); on phones it lines up with (b) (board U2, G1). */
function Label({
  all,
  sub = false,
  subs,
  text,
}: {
  all: string[];
  sub?: boolean;
  subs: string[];
  text: string;
}) {
  if (all.length === 0) return <span />;
  return (
    <span className="grid pr-2.5 font-content-strong md:pr-3">
      {all.map((item) => (
        <span
          aria-hidden
          className="invisible col-start-1 row-start-1"
          key={item}
        >
          {item}
        </span>
      ))}
      {subs.map((item) => (
        <span
          aria-hidden
          className="invisible col-start-1 row-start-1 @min-[36rem]/question:pl-4"
          key={`sub-${item}`}
        >
          {item}
        </span>
      ))}
      <span
        className={cn(
          'col-start-1 row-start-1',
          sub && '@min-[36rem]/question:pl-4'
        )}
      >
        {text}
      </span>
    </span>
  );
}

export interface QuestionViewProps {
  /** False where the question's marks already show beside it, as in a
   * review result's row; parts keep theirs. */
  headerMarks?: boolean;
  question: Question | LearnerQuestion;
  questionNumber?: number;
  /** Returns grid items for the part row; an answer spans `col-[2/-1]`. */
  renderAnswer?: (part: QuestionPart | LearnerPart) => ReactNode;
  /** A block as the caller draws it; `view` is the block as drawn here
   * when it differs from a plain view (a gaps part's text with its fields). */
  renderBlock?: (
    block: QuestionBlock,
    index: number,
    section: BlockSection,
    view?: ReactNode
  ) => ReactNode;
  /** A part's key sections (marking scheme, sample answer, explanation),
   * grid items as the answer's: under the answer, or under both columns of a
   * split question (Epo 2026-11-22). */
  renderKey?: (part: QuestionPart | LearnerPart) => ReactNode;
  renderMarks?: (part: QuestionPart | LearnerPart) => ReactNode;
  review?: boolean;
  /** Right of a title, after its marks: the question's (no part id) or a
   * part's (several parts); the question dialog's issue icons. */
  titleAside?: (partId?: string) => ReactNode;
  /** The header's total when it is not the question's marks: a review's
   * "6 / 8 marks" (board U2). */
  totalMarks?: ReactNode;
}

export function QuestionView({
  question,
  questionNumber,
  review = false,
  totalMarks,
  headerMarks = true,
  renderAnswer,
  renderKey,
  renderBlock,
  renderMarks,
  titleAside,
}: QuestionViewProps) {
  const split = question.layout === 'split';
  // A lone part needs no label, and the header's marks stand in for its own.
  // With no stem either, its first text block joins the header.
  const lone = isLonePart(question);
  const merged = lone && question.stem.length === 0;
  const lead = merged ? question.parts[0].blocks : question.stem;
  const firstInHeader =
    (merged || question.layout === 'paper') && lead[0]?.type === 'text';
  const partOffset = Number(merged && firstInHeader);
  const total = questionMarks(question);
  const blocks = (items: QuestionBlock[], section: BlockSection, offset = 0) =>
    items.map((block, i) => (
      <div key={i}>
        {renderBlock ? (
          renderBlock(block, i + offset, section)
        ) : (
          <QuestionBlockView block={block} />
        )}
      </div>
    ));
  const partBlocks = (part: QuestionPart | LearnerPart) =>
    part.blocks.slice(partOffset);
  const items = questionItems<QuestionPart | LearnerPart>(question);
  const labels = [
    ...new Set([
      ...(questionNumber == null ? [] : [`${questionNumber}.`]),
      ...(lone ? [] : items.map((item) => item.label)),
    ]),
  ];
  const subLabels = [
    ...new Set(
      items.flatMap((item) =>
        item.kind === 'group' ? item.parts.map((sub) => sub.label) : []
      )
    ),
  ];
  const label = (text: string, sub = false) => (
    <Label all={labels} sub={sub} subs={subLabels} text={text} />
  );
  // A part's key: the caller's sections, then an editor's answer key.
  const keys = (part: QuestionPart | LearnerPart) => (
    <>
      {renderKey?.(part)}
      {review && isAuthoredPart(part) && (
        <div className="col-start-2 min-w-0">
          <PartAnswerKey
            part={part}
            solution={blocks(part.solution, {
              partId: part.id,
              solution: true,
            })}
          />
        </div>
      )}
    </>
  );
  const hasKeys = (part: QuestionPart | LearnerPart) =>
    !!renderKey?.(part) || (review && isAuthoredPart(part));
  const partRow = (
    part: QuestionPart | LearnerPart,
    text: string,
    sub = false
  ) => (
    <li
      className={cn(
        'grid grid-cols-[auto_minmax(0,1fr)_auto] gap-y-3',
        // A lone part has no label: on narrow widths its empty column
        // closes so the part lines up with the stem.
        lone && '@max-[36rem]/question:grid-cols-[0_minmax(0,1fr)_auto]'
      )}
      key={part.id}
    >
      {lone ? (
        <span className="overflow-hidden">{label('')}</span>
      ) : (
        label(text, sub)
      )}
      {partBlocks(part).length > 0 && (
        <div className="min-w-0 space-y-3">
          {blocks(partBlocks(part), { partId: part.id }, partOffset)}
        </div>
      )}
      {!lone && (
        <span className="col-start-3 flex items-start gap-1 whitespace-nowrap pt-1 pl-1.5 text-fg-muted text-sm md:pl-2">
          {renderMarks ? renderMarks(part) : marksText(part.marks)}
          {titleAside?.(part.id)}
        </span>
      )}
      {renderAnswer ? (
        renderAnswer(part)
      ) : (
        <Choices part={part} twoColumns={optionColumns(question)} />
      )}
      {!split && keys(part)}
    </li>
  );
  // 1A: number, part label and text share one column grid so every text line
  // starts at the same x; marks stay smaller than the question text. The
  // label column is as wide as the question's widest label. Below 36rem of
  // the question's own width (phones, the Study panel) every layout reads as
  // split does: number and marks on the top row, the stem full width under.
  return (
    <article
      className="@container/question min-w-0 space-y-4 text-[15px] leading-relaxed"
      data-content-surface="quiz"
    >
      <header className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-baseline">
        {label(questionNumber == null ? '' : `${questionNumber}.`)}
        <div
          className={cn(
            'min-w-0',
            firstInHeader &&
              '@max-[36rem]/question:col-span-full @max-[36rem]/question:row-start-2 @max-[36rem]/question:pt-4'
          )}
        >
          {firstInHeader &&
            blocks(
              lead.slice(0, 1),
              merged ? { partId: question.parts[0].id } : {}
            )}
        </div>
        <span className="@max-[36rem]/question:col-start-3 @max-[36rem]/question:row-start-1 flex items-center gap-1 whitespace-nowrap pl-1.5 text-fg-muted text-sm md:pl-2">
          {headerMarks &&
            (lone && renderMarks
              ? renderMarks(question.parts[0])
              : (totalMarks ?? marksText(total)))}
          {titleAside?.()}
        </span>
      </header>
      <div
        className={cn(
          'grid min-w-0 gap-6',
          // By the question's own width, so it stacks in the Study panel.
          question.layout === 'split' &&
            '@min-[36rem]/question:grid-cols-2 @min-[36rem]/question:gap-8'
        )}
      >
        {question.stem.length > Number(firstInHeader) && (
          <div
            className={cn(
              'min-w-0',
              question.layout === 'paper' &&
                'grid @max-[36rem]/question:grid-cols-1 grid-cols-[auto_minmax(0,1fr)]'
            )}
          >
            {question.layout === 'paper' && (
              <span className="@max-[36rem]/question:hidden">{label('')}</span>
            )}
            <div className="min-w-0 space-y-4">
              {blocks(
                question.stem.slice(Number(firstInHeader)),
                {},
                Number(firstInHeader)
              )}
            </div>
          </div>
        )}
        <ol className="min-w-0 space-y-6">
          {items.map((item) =>
            item.kind === 'part' ? (
              partRow(item.part, item.label)
            ) : (
              // Text and figures at part level, no marks of its own; its parts
              // follow as siblings, as printed.
              <Fragment key={item.group.id}>
                <li
                  className="grid grid-cols-[auto_minmax(0,1fr)_auto] gap-y-3"
                  data-group-id={item.group.id}
                >
                  {label(item.label)}
                  {item.group.blocks.length > 0 && (
                    <div className="min-w-0 space-y-3">
                      {blocks(item.group.blocks, { groupId: item.group.id })}
                    </div>
                  )}
                </li>
                {item.parts.map((sub) => partRow(sub.part, sub.label, true))}
              </Fragment>
            )
          )}
        </ol>
      </div>
      {split && (
        // Out of the two columns, the width of the question, each part's key
        // under its label.
        <ol className="min-w-0 space-y-6">
          {items
            .flatMap((item) =>
              item.kind === 'part'
                ? [{ label: item.label, part: item.part, sub: false }]
                : item.parts.map((p) => ({
                    label: p.label,
                    part: p.part,
                    sub: true,
                  }))
            )
            .filter(({ part }) => hasKeys(part))
            .map(({ label: text, part, sub }) => (
              <li
                className={cn(
                  'grid grid-cols-[auto_minmax(0,1fr)_auto] gap-y-3',
                  lone &&
                    '@max-[36rem]/question:grid-cols-[0_minmax(0,1fr)_auto]'
                )}
                key={part.id}
              >
                {lone ? (
                  <span className="overflow-hidden">{label('')}</span>
                ) : (
                  label(text, sub)
                )}
                {keys(part)}
              </li>
            ))}
        </ol>
      )}
    </article>
  );
}

export function QuestionReview({
  question,
  renderAnswer,
  renderBlock,
  questionNumber,
  headerMarks,
}: Omit<QuestionViewProps, 'question' | 'review'> & { question: Question }) {
  const marks = questionMarks(question);
  const awarded = question.parts.reduce(
    (sum, part) => sum + (part.awarded ?? 0),
    0
  );
  const graded = question.parts.some((part) => part.awarded != null);
  // Not marked isn't 0: its marks read "—" (Epo 2026-11-06, Q664 B).
  const shown = question.parts.every((part) => part.pending)
    ? '—'
    : String(awarded);
  return (
    <QuestionView
      headerMarks={headerMarks}
      question={question}
      questionNumber={questionNumber}
      renderAnswer={(part) =>
        isAuthoredPart(part) ? renderAnswer?.(part) : null
      }
      renderBlock={renderBlock}
      renderKey={(part) => {
        if (!isAuthoredPart(part)) return null;
        // Closed parts have no scheme: their answer key and solution explain them.
        const items = part.markscheme ?? [];
        // The sample answer has its own section after the scheme
        // (Epo 2026-11-15).
        const sample = hasSample(part) && (
          <div className="col-start-2 grid min-w-0 gap-1.5 text-sm">
            <p className="t-meta font-content-strong text-fg-muted">
              {m.question_ui_sample_answer_heading()}
            </p>
            <SampleView part={part} />
          </div>
        );
        if (items.length === 0 && !sample && part.solution.length === 0)
          return null;
        // Open under its heading, as the Sample answer is (Epo 2026-11-18).
        const solution = part.solution.length > 0 && (
          <div className="col-start-2 grid min-w-0 gap-1.5">
            <p className="t-meta text-fg-secondary">
              {m.question_ui_worked_solution()}
            </p>
            {part.solution.map((block, i) => (
              <QuestionBlockView block={block} key={i} />
            ))}
          </div>
        );
        if (items.length === 0)
          return (
            <>
              {sample}
              {solution}
            </>
          );
        // A model-marked part (R1, Epo 2026-11-06): its marking scheme in the
        // open, each point with its mark once marked, then the sample answer.
        return (
          <>
            <div className="col-start-2 grid min-w-0 gap-1.5 text-sm">
              <p className="t-meta font-content-strong text-fg-muted">
                {m.question_ui_marking_scheme()}
              </p>
              <ul className="grid gap-1">
                {items.map((item, i) => {
                  const award = part.itemAwards?.[i];
                  const tone =
                    award == null
                      ? 'text-fg-muted'
                      : award === item.marks
                        ? 'text-tint-success-fg'
                        : award > 0
                          ? 'text-tint-warning-fg'
                          : 'text-tint-error-fg';
                  return (
                    <li
                      className="grid grid-cols-[18px_minmax(0,1fr)_auto] items-baseline gap-2"
                      key={i}
                    >
                      <span className={cn('self-center', tone)}>
                        {award != null && (
                          <Icon
                            name={
                              award === item.marks
                                ? 'check'
                                : award > 0
                                  ? 'minus'
                                  : 'x'
                            }
                            size={16}
                          />
                        )}
                      </span>
                      <TextView className="min-w-0" text={item.text} />
                      <span className={cn('shrink-0 text-sm', tone)}>
                        {award == null
                          ? `[${item.marks}]`
                          : `${award} / ${item.marks}`}
                      </span>
                    </li>
                  );
                })}
              </ul>
            </div>
            {sample}
            {solution}
          </>
        );
      }}
      renderMarks={(part) => {
        const awarded =
          'awarded' in part && !part.pending ? part.awarded : undefined;
        const max = part.marks;
        return (
          <span
            className={cn(
              'font-content-strong',
              awarded == null
                ? 'text-fg-muted'
                : awarded === max
                  ? 'text-tint-success-fg'
                  : awarded > 0
                    ? 'text-tint-warning-fg'
                    : 'text-tint-error-fg'
            )}
          >
            {awarded ?? '—'} / {max}
          </span>
        );
      }}
      totalMarks={
        graded &&
        (marks === 1
          ? m.question_ui_result_mark({ awarded: shown })
          : m.question_ui_result_marks({
              awarded: shown,
              marks: String(marks),
            }))
      }
    />
  );
}
