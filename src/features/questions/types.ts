import { EMBED_CATALOG } from '@/api/embeds.generated';
import type { Board, GraphElement } from '@/features/graph/model';
import { m } from '@/i18n';

/** A graph's elements: the one graph model (src/features/graph/model.ts). */
export type { GraphElement } from '@/features/graph/model';

export const QUESTION_TYPES = [
  'mcq',
  'boolean',
  'short',
  'matching',
  'ordering',
  'open',
  'gaps',
  'canvas',
  'coding',
] as const;

export type QuestionType = (typeof QUESTION_TYPES)[number];
export type CognitiveLevel = 'recall' | 'application' | 'analysis';

export type TextBlock = { type: 'text'; text: string };
type ChartEmbed = Extract<
  (typeof EMBED_CATALOG.embeds)[number],
  { kind: 'chart' }
>;
/** The chart kinds, from the embed catalog's chart schema. */
export const CHART_KINDS = (() => {
  const embed = EMBED_CATALOG.embeds.find(
    (e): e is ChartEmbed => e.kind === 'chart'
  );
  if (!embed) throw new Error('The embed catalog has no chart.');
  return embed.schema.properties.kind.enum;
})();
export type ChartKind = (typeof CHART_KINDS)[number];

export type ChartBlock = {
  type: 'chart';
  kind: ChartKind;
  title: string;
  labels: string[];
  /** One value per label; null draws nothing (an empty cell). */
  series: { name: string; values: (number | null)[] }[];
  xTitle?: string;
  yTitle?: string;
  gridlines?: 'normal' | 'fine';
  /** A caption in notes and the accessible label (optional). */
  description?: string;
};
/** Series of [x, y] points over numeric axes: drawn as straight segments in
 * x order (`line`, the default) or as dots (`scatter`), with optional dashed
 * reference lines and labelled points. */
export type PlotBlock = {
  type: 'plot';
  kind?: 'line' | 'scatter';
  title: string;
  xTitle: string;
  yTitle: string;
  unit?: string;
  series: { name: string; points: [number, number][] }[];
  lines?: { axis: 'x' | 'y'; value: number; label?: string }[];
  marks?: { x: number; y: number; label: string }[];
  /** A caption in notes and the accessible label (optional). */
  description?: string;
};
export type GraphBlock = {
  type: 'graph';
  board: Board;
  elements: GraphElement[];
  /** The size it is drawn at; no picture is stored, every view draws the
   * elements (Epo 2026-11-16). */
  width: number;
  height: number;
  /** Alt text and grading text (optional). */
  description?: string;
};
export type TableBlock = { type: 'table'; header: boolean; rows: string[][] };
export type ImageBlock = {
  type: 'image';
  /** Bank images are public URLs; quiz images are private workspace editor assets. */
  image: { url: string } | { assetId: string };
  width: number;
  height: number;
  /** Alt text and grading text (optional). */
  description?: string;
  attribution?: string;
};
/** A canvas (Epo 2026-11-23), in the stem, a group's blocks or a part's
 * blocks, one a list (never an explanation): empty, or drawn with its board
 * (a gzipped BlockSuite board, the `board` editor asset purpose) and a
 * picture of it (an ordinary quiz image), both the quiz's editor assets and
 * always together. A drawn one may hold pictures (Epo 2026-12-10, P8):
 * `pictures` names each picture's id on the board (its image block's
 * `sourceId`) to the image asset holding its file, at most `PICTURES_MAX`
 * (serverDrawn.ts), so a copy changes only the assets. A canvas part answers
 * on its own canvas or the one above it (`partAnswerCanvas`); any other
 * canvas is only looked at. The bank holds none. */
export type CanvasBlock =
  | { type: 'canvas' }
  | {
      type: 'canvas';
      board: string;
      image: string;
      pictures?: Record<string, string>;
    };
/** The canvases a block list holds. */
export const canvasCount = (blocks: readonly QuestionBlock[]) =>
  blocks.filter((block) => block.type === 'canvas').length;
export type QuestionBlock =
  | TextBlock
  | ChartBlock
  | PlotBlock
  | GraphBlock
  | TableBlock
  | ImageBlock
  | { type: 'film'; fileId: string }
  | CanvasBlock;

export {
  CODING_CASES_MAX,
  CODING_SOURCE_MAX,
  CODING_TEXT_MAX,
} from './codingLimits';
export const codingLanguageNames = {
  java: 'Java',
  javascript: 'JavaScript',
  python: 'Python',
  typescript: 'TypeScript',
};

export type CodingCase = { input: string; expected: string };
export type CodingPrompt = {
  type: 'coding';
  language: keyof typeof codingLanguageNames;
  /** A whole program (Epo 2026-12-14): each test's input arrives on standard
   * input and what it prints is compared. Absent: `solve(input)`. */
  program?: true;
  starter: string;
  samples: CodingCase[];
};
export type CodingAnswer = CodingPrompt & {
  hidden: CodingCase[];
  reference?: string;
};
/** Outputs follow the hidden inputs in order. A failed case returns null. */
export type CodingSubmission = { source: string; outputs?: (string | null)[] };

export type QuestionAnswer =
  | CodingAnswer
  /** One or more correct options (Epo 2026-10-15): one is answered as a single
   * choice, several as checkboxes under a hint (Epo 2026-11-08). */
  | {
      type: 'mcq';
      options: string[];
      correct: number[];
      /** Multiple answer (Epo 2026-11-15, as Canvas and Google Forms):
       * checkboxes even with one correct option. Several correct options are
       * checkboxes without it too. */
      multiple?: true;
      /** Shuffle options (Epo 2026-11-15, as Canvas): members see the options
       * shuffled, the `locked` indices (sorted, only with it) in place. */
      shuffle?: true;
      locked?: number[];
    }
  | { type: 'boolean'; correct: boolean }
  | { type: 'short'; accepted: string[]; unit?: string; tolerance?: number }
  | {
      type: 'matching';
      options: string[];
      pairs: { left: string; right: number }[];
    }
  | { type: 'ordering'; items: string[] }
  | { type: 'open'; accepted: string[] }
  /** One accepted list per numbered gap written in the part's text. */
  | { type: 'gaps'; accepted: string[][] }
  /** Answered on a canvas the author draws the question on (Epo 2026-11-23),
   * the part's own or, `shared`, the nearest one above it
   * (`partAnswerCanvas`), and marked like an open part against its marking
   * items. A quiz's part may hold a drawn sample answer (Q3). */
  | { type: 'canvas'; sample?: DrawnSample; shared?: true };

/** A drawn sample answer: its board (to edit again) and its image (shown after
 * a check and sent to marking), both the quiz's editor assets. */
export type DrawnSample = { board: string; image: string };

/** Answer types a model marks against the part's marking items. */
export const modelMarked = (type: QuestionType) =>
  type === 'open' || type === 'canvas';

/** An open part's marking item; harder steps can carry more whole marks. */
export type MarkItem = { text: string; marks: number };

/** Text and figures over the parts that name it (Epo 2026-11-04): a stem's
 * block kinds and caps, no answer or marks. One level: a group holds parts,
 * never another group, and a part names its group in `group`. */
export type QuestionGroup = { id: string; blocks: QuestionBlock[] };

export type QuestionPart = {
  calculation?: string;
  id: string;
  /** The group it sits in; a group's parts are next to each other in `parts`. */
  group?: string;
  blocks: QuestionBlock[];
  answer: QuestionAnswer;
  marks: number;
  /** Open and canvas parts only, adding up to `marks`; closed answers are
   * their own key. */
  markscheme?: MarkItem[];
  solution: QuestionBlock[];
  /** Attempt snapshots only; authored content rejects these fields. */
  awarded?: number;
  /** Open parts: none, half or all of each item's marks, summing to `awarded`. */
  itemAwards?: number[];
  /** Open parts no one has marked yet ("Not marked"). */
  pending?: boolean;
  /** Open parts: a rule the answer broke, in the AI's plain words, and what code
   * told apart (`copied`, `instructions`), which shows as an error. */
  aiComment?: string;
  aiFlag?: string;
  /** Matching, gaps and coding parts: whether each pair, gap or hidden case was right. */
  itemResults?: boolean[];
};
export type Question = {
  id: string;
  stem: QuestionBlock[];
  /** Absent when it has none. Labels and places come from `parts`. */
  groups?: QuestionGroup[];
  parts: QuestionPart[];
  layout: 'paper' | 'split';
  labels: 'letters' | 'numbers';
  level?: CognitiveLevel;
  /** Its own topics, at most QUESTION_TOPICS_MAX of the quiz's workspace's
   * (Epo 2026-11-15); absent or empty follows the quiz's topic, and an id the
   * workspace no longer holds is ignored. */
  topicIds?: string[];
};

export type LearnerAnswer =
  | CodingPrompt
  /** `multiple` only when several options are correct (Epo 2026-11-08).
   * `order`, with Shuffle options: each shown option's authored index, which
   * an answer stores. */
  | { type: 'mcq'; options: string[]; multiple?: true; order?: number[] }
  | { type: 'boolean' | 'open' }
  | { type: 'short'; unit?: string }
  | { type: 'matching'; options: string[]; left: string[] }
  | { type: 'ordering'; items: string[] }
  | { type: 'gaps'; gaps: number }
  /** `shared`: answered in the canvas above (`partAnswerCanvas`). */
  | { type: 'canvas'; shared?: true };
export type LearnerPart = {
  id: string;
  group?: string;
  blocks: QuestionBlock[];
  answer: LearnerAnswer;
  marks: number;
};
export type LearnerQuestion = Omit<Question, 'parts'> & {
  calculated?: boolean;
  parts: LearnerPart[];
};

export const hasCoding = (question: Question | LearnerQuestion) =>
  question.parts.some((part) => part.answer.type === 'coding');

/** Where a canvas sits: the stem, a group's blocks or a part's blocks. */
export type CanvasPlace =
  | { section: 'stem' }
  | { section: 'group'; groupId: string }
  | { section: 'part'; partId: string };
/** A canvas block, where it sits and its index in that list. */
export type AnswerCanvas = {
  block: CanvasBlock;
  index: number;
  place: CanvasPlace;
};

/**
 * The canvas a canvas part answers in (Epo 2026-11-23), for an authored or a
 * learner's question: its own blocks' first canvas, or, answered in the
 * canvas above (`shared`), the first canvas of its group's blocks when it is
 * in a group that holds one, else the stem's. Null for a part of another
 * type, or when that canvas is missing (the validators refuse it). Go's
 * `questions.PartAnswerCanvas` is the same.
 */
export function partAnswerCanvas(
  question: Question | LearnerQuestion,
  part: QuestionPart | LearnerPart
): AnswerCanvas | null {
  if (part.answer.type !== 'canvas') return null;
  const first = (blocks: readonly QuestionBlock[], place: CanvasPlace) => {
    const index = blocks.findIndex((block) => block.type === 'canvas');
    const block = blocks[index];
    return block?.type === 'canvas' ? { block, index, place } : null;
  };
  if (!part.answer.shared)
    return first(part.blocks, { partId: part.id, section: 'part' });
  const group = question.groups?.find((item) => item.id === part.group);
  return (
    (group && first(group.blocks, { groupId: group.id, section: 'group' })) ??
    first(question.stem, { section: 'stem' })
  );
}

/** A numbered blank in a gaps part's text, written "(1) ______". */
export const GAP_MARKER = /\((\d+)\) ?_{3,}/g;

/** The blank numbers a gaps part's text blocks contain, in order. */
export function gapNumbers(blocks: QuestionBlock[]): number[] {
  return blocks.flatMap((block) =>
    block.type === 'text'
      ? [...block.text.matchAll(GAP_MARKER)].map((match) => Number(match[1]))
      : []
  );
}

/** Blank `number` as a gaps part's text writes it. */
export const gapText = (number: number) => `(${number}) ______`;

/** The blocks with their blanks numbered 1 to n in reading order. */
export function renumberGaps(blocks: QuestionBlock[]): QuestionBlock[] {
  let number = 0;
  return blocks.map((block) =>
    block.type === 'text'
      ? {
          ...block,
          text: block.text.replace(GAP_MARKER, () => gapText(++number)),
        }
      : block
  );
}

/** A gaps part with text block `index` set to `text`, whose blanks take
 * `lists` as their accepted answers, in order: the part's later blanks are
 * renumbered and its other lists stay with their blanks. */
export function withGapsText(
  part: QuestionPart,
  index: number,
  text: string,
  lists: string[][]
): QuestionPart {
  const block = part.blocks[index];
  if (part.answer.type !== 'gaps' || block?.type !== 'text') return part;
  const start = gapNumbers(part.blocks.slice(0, index)).length;
  const count = gapNumbers([block]).length;
  const accepted = part.answer.accepted;
  return {
    ...part,
    answer: {
      ...part.answer,
      accepted: [
        ...accepted.slice(0, start),
        ...lists,
        ...accepted.slice(start + count),
      ],
    },
    blocks: renumberGaps(
      part.blocks.map((item, i) => (i === index ? { ...block, text } : item))
    ),
  };
}

/** A gaps part without its block `index`: the blanks after it renumbered
 * and its own blanks' accepted answers gone with it. */
export function withoutGapsBlock(
  part: QuestionPart,
  index: number
): QuestionPart {
  const block = part.blocks[index];
  const blocks = renumberGaps(part.blocks.filter((_, i) => i !== index));
  if (part.answer.type !== 'gaps' || !block) return { ...part, blocks };
  const start = gapNumbers(part.blocks.slice(0, index)).length;
  const count = gapNumbers([block]).length;
  return {
    ...part,
    answer: {
      ...part.answer,
      accepted: part.answer.accepted.filter(
        (_, i) => i < start || i >= start + count
      ),
    },
    blocks,
  };
}

/** Each block's blanks' accepted answers, block by block. */
export function gapListsByBlock(part: QuestionPart): string[][][] {
  const accepted = part.answer.type === 'gaps' ? part.answer.accepted : [];
  let at = 0;
  return part.blocks.map((block) => {
    const count = gapNumbers([block]).length;
    at += count;
    return accepted.slice(at - count, at);
  });
}

/** A gaps part with `blocks` in place of its own and `lists` their blanks'
 * answers block by block (`gapListsByBlock`), renumbered in reading order:
 * blocks moved or split keep their blanks' answers. */
export function withGapsBlocks(
  part: QuestionPart,
  blocks: QuestionBlock[],
  lists: string[][][]
): QuestionPart {
  if (part.answer.type !== 'gaps') return { ...part, blocks };
  const used = gapListsByBlock(part).flat().length;
  return {
    ...part,
    answer: {
      ...part.answer,
      accepted: [...lists.flat(), ...part.answer.accepted.slice(used)],
    },
    blocks: renumberGaps(blocks),
  };
}

/** Whether an mcq has several correct options, read from its key or, for a
 * learner, the `multiple` flag: one is a single choice, several are checkboxes
 * under a hint (Epo 2026-11-08). */
export function multipleAnswers(answer: QuestionAnswer | LearnerAnswer) {
  if (answer.type !== 'mcq') return false;
  return 'correct' in answer
    ? answer.multiple === true || answer.correct.length > 1
    : answer.multiple === true;
}

/** Option indices as Shuffle options shows them: the locked ones in their
 * own places, the rest shuffled by `random` into the others. */
export function shuffledOrder(
  count: number,
  locked: readonly number[] = [],
  random: () => number = Math.random
): number[] {
  const keep = new Set(locked);
  const free = Array.from({ length: count }, (_, i) => i).filter(
    (i) => !keep.has(i)
  );
  for (let i = free.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [free[i], free[j]] = [free[j], free[i]];
  }
  let next = 0;
  return Array.from({ length: count }, (_, i) =>
    keep.has(i) ? i : free[next++]
  );
}

/** An mcq's options as a learner sees them, each with its authored index
 * (what an answer stores): a learner view's `order`, else as written. */
export function shownOptions(
  answer: Extract<QuestionAnswer | LearnerAnswer, { type: 'mcq' }>
): { index: number; text: string }[] {
  const order =
    'order' in answer && answer.order
      ? answer.order
      : answer.options.map((_, i) => i);
  return order.map((index) => ({ index, text: answer.options[index] ?? '' }));
}

/** Authored parts carry a worked solution; learner parts never do. */
export function isAuthoredPart(
  part: QuestionPart | LearnerPart
): part is QuestionPart {
  return 'solution' in part;
}

export function questionMarks(question: Question | LearnerQuestion): number {
  return question.parts.reduce((total, part) => total + part.marks, 0);
}

/** A new question, its text and answer filled as Google Forms fills a new
 * question's (Epo 2026-11-15), so it starts with no issue to show. */
export function blankQuestion(): Question {
  return {
    id: crypto.randomUUID(),
    labels: 'letters',
    layout: 'paper',
    parts: [
      {
        answer: { accepted: [m.question_default_answer()], type: 'short' },
        blocks: [{ text: m.question_default_question(), type: 'text' }],
        id: crypto.randomUUID(),
        marks: 1,
        solution: [],
      },
    ],
    stem: [],
  };
}

/** An open part's marks: its marking items' total. Its editor stops adding
 * at a total of QUESTION_MARKS_MAX; two editors' adds at once may pass it, a
 * limit a merge can pass like any other (Epo 2026-11-22, "Yes, A
 * everywhere"), and every reader takes the total. Past twice the cap it is
 * the warning the user tunes (Epo 2026-10-14). */
export function schemeMarks(items: MarkItem[]): number {
  return items.reduce((sum, item) => sum + item.marks, 0);
}

/** A figure without a blank description: descriptions are optional. */
function withoutBlankDescription<B extends { description?: string }>(
  block: B
): B {
  if (block.description === undefined || block.description.trim()) return block;
  const { description: _, ...rest } = block;
  return rest as B;
}

/** A block without blanks: a blank description goes, a table's shorter rows
 * take empty cells up to the longest (a longer row adds a column), and a
 * chart series short of its labels takes nulls, an empty value (NaN) being
 * null (Epo 2026-10-14). A series longer than its labels stays invalid. */
export function blockWithoutBlanks(block: QuestionBlock): QuestionBlock {
  switch (block.type) {
    case 'text':
    case 'canvas':
    case 'film':
      return block;
    case 'table': {
      const width = Math.max(0, ...block.rows.map((row) => row.length));
      return {
        ...block,
        rows: block.rows.map((row) =>
          Array.from({ length: width }, (_, i) => row[i] ?? '')
        ),
      };
    }
    case 'chart':
      return withoutBlankDescription({
        ...block,
        series: block.series.map((series) => ({
          ...series,
          values: Array.from(
            { length: Math.max(block.labels.length, series.values.length) },
            (_, i) => {
              const value = series.values[i];
              return Number.isFinite(value) ? value : null;
            }
          ),
        })),
      });
    default:
      return withoutBlankDescription(block);
  }
}

/** The question without blanks: empty text blocks, a blank short-answer unit
 * and blank accepted answers (a blank's too) never leave it incomplete (no
 * accepted answer left does), and saves and the quiz projection drop them,
 * with every block as `blockWithoutBlanks` keeps it (Epo 2026-10-14). Blank marking items go too, and then the part's marks are
 * the rest's (`schemeMarks`, Epo 2026-10-15). */
export function withoutBlanks(question: Question): Question {
  const keep = (blocks: QuestionBlock[]) =>
    blocks
      .filter((block) => block.type !== 'text' || block.text.trim())
      .map(blockWithoutBlanks);
  const filled = (values: string[]) => values.filter((value) => value.trim());
  const answer = (answer: QuestionAnswer): QuestionAnswer => {
    if (answer.type === 'short')
      return answer.unit?.trim()
        ? { ...answer, accepted: filled(answer.accepted) }
        : { accepted: filled(answer.accepted), type: 'short' };
    if (answer.type === 'open')
      return { ...answer, accepted: filled(answer.accepted) };
    if (answer.type === 'gaps')
      return { ...answer, accepted: answer.accepted.map(filled) };
    return answer;
  };
  const scheme = (part: QuestionPart) => {
    const items = part.markscheme?.filter((item) => item.text.trim());
    return items && items.length !== part.markscheme?.length
      ? { marks: schemeMarks(items), markscheme: items }
      : {};
  };
  return {
    ...question,
    ...(question.groups && {
      groups: question.groups.map((group) => ({
        ...group,
        blocks: keep(group.blocks),
      })),
    }),
    parts: question.parts.map((part) => ({
      ...part,
      answer: answer(part.answer),
      blocks: keep(part.blocks),
      solution: keep(part.solution),
      ...scheme(part),
    })),
    stem: keep(question.stem),
  };
}

/** The question with its editor asset ids (images, drawn canvases and drawn
 * sample answers) swapped through `ids` (others kept). */
export function replaceAssetIds(
  question: Question,
  ids: Map<string, string>
): Question {
  const id = (asset: string) => ids.get(asset) ?? asset;
  const swap = (block: QuestionBlock): QuestionBlock => {
    if (block.type === 'canvas')
      return 'board' in block
        ? {
            board: id(block.board),
            image: id(block.image),
            ...(block.pictures && {
              pictures: Object.fromEntries(
                Object.entries(block.pictures).map(([picture, asset]) => [
                  picture,
                  id(asset),
                ])
              ),
            }),
            type: 'canvas',
          }
        : block;
    if (block.type !== 'image' || !('assetId' in block.image)) return block;
    const assetId = ids.get(block.image.assetId);
    return assetId ? { ...block, image: { assetId } } : block;
  };
  const answer = (part: Question['parts'][number]): QuestionAnswer =>
    part.answer.type === 'canvas' && part.answer.sample
      ? {
          ...part.answer,
          sample: {
            board: id(part.answer.sample.board),
            image: id(part.answer.sample.image),
          },
        }
      : part.answer;
  return {
    ...question,
    ...(question.groups && {
      groups: question.groups.map((group) => ({
        ...group,
        blocks: group.blocks.map(swap),
      })),
    }),
    parts: question.parts.map((part) => ({
      ...part,
      answer: answer(part),
      blocks: part.blocks.map(swap),
      solution: part.solution.map(swap),
    })),
    stem: question.stem.map(swap),
  };
}

/** Editor assets referenced by a quiz question's images, its drawn canvases
 * (the pictures on their boards too) and its drawn sample answers. */
export function questionAssetIds(question: Question): string[] {
  return [
    ...[
      ...question.stem,
      ...(question.groups ?? []).flatMap((group) => group.blocks),
      ...question.parts.flatMap((part) => [...part.blocks, ...part.solution]),
    ].flatMap((block) => {
      if (block.type === 'canvas')
        return 'board' in block
          ? [block.board, block.image, ...Object.values(block.pictures ?? {})]
          : [];
      return block.type === 'image' && 'assetId' in block.image
        ? [block.image.assetId]
        : [];
    }),
    ...question.parts.flatMap((part) =>
      part.answer.type === 'canvas' && part.answer.sample
        ? [part.answer.sample.board, part.answer.sample.image]
        : []
    ),
  ];
}
