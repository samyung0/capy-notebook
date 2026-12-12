/** The browser's side of the formula row parity test
 * (todo-canvas-picture-renderer.md §3): each row of the corpus read as every
 * graph reads it (`readExpression`), refused with its error's message key, or
 * drawn through `expressionRuns` in one or more frames as the points each run
 * passes. results.jsonl in the picture crate's fixtures holds the answers, a
 * case a line; the crate's Rust port (`kinds/plane/expression.rs`,
 * `curves.rs`) is held to them, rowParity.test.ts holds them to this code,
 * and `pnpm run gen:row-parity` writes them again. */

import { RowError, readExpression } from '@/features/questions/graphSyntax';
import { m } from '@/i18n';
import { expressionRuns } from './draw';
import captured from './jessiecode-values.json';

export const RESULTS = new URL(
  '../../../collaboration-rs/crates/picture/fixtures/rows/results.jsonl',
  import.meta.url
);

/** A frame `[w, h]` in pixels seen from `[left, top, ppu]`. */
type Look = { frame: [number, number]; view: [number, number, number] };

/** Ten units across and 7.5 up round the origin, in a small frame. */
const LOOK: Look = { frame: [200, 150], view: [-5, 3.75, 20] };
const FAR: Look = { frame: [300, 200], view: [-500, 340, 0.3] };
const NEAR: Look = { frame: [200, 150], view: [0.999, 0.0004, 100_000] };
const ASIDE: Look = { frame: [160, 120], view: [95, 4020, 0.5] };

/** Rows as typed in a row's math field, or as plain text. */
const ROWS: (string | [string, ...Look[]])[] = [
  // Functions as MathLive writes them.
  'y=0.5x^{2}-3',
  'y=x',
  'y=2x+1',
  'f\\left(x\\right)=x^{3}-2x',
  'f\\left(x\\right)=\\sin\\left(2x\\right)',
  'g(x)=\\frac{x}{2}',
  'x^{2}',
  '3x+1',
  'y=\\frac{1}{x}',
  'y=\\frac{1}{x^{2}}',
  'y=\\frac{x^{2}-1}{x-1}',
  'y=\\frac{1}{x-2}+1',
  ['y=\\tan x', LOOK, FAR, { frame: [300, 200], view: [-20, 10, 15] }],
  'y=\\tan\\left(x\\right)',
  'y=\\sqrt{x}',
  'y=\\sqrt[3]{x}',
  'y=\\sqrt[4]{x}',
  'y=\\sqrt[3]{x-1}+\\sqrt{2}',
  'y=\\ln x',
  'y=\\log x',
  'y=\\log_{2}x',
  'y=\\log_2\\left(x\\right)',
  'y=\\log\\left(x,2\\right)',
  'y=\\log\\left(8,x\\right)',
  ['y=e^{x}', LOOK, FAR],
  'y=\\exp\\left(x\\right)',
  'y=\\exponentialE^{x}',
  'y=e^{-x}\\cdot\\pi',
  'y=2\\pi x',
  'y=3\\times x^{10}',
  'y=\\ln x+\\exp\\left(x\\right)',
  'y=\\left|x\\right|',
  'y=\\left|x-1\\right|',
  'y=2|x|',
  'y=|x|+|x-2|',
  'y=\\left\\lfloor x\\right\\rfloor',
  'y=\\lceil x\\rceil',
  'y=\\left\\lfloor x\\right\\rfloor+\\lceil x\\rceil',
  'y=\\sin x',
  'y=\\cos^{2}x',
  'y=\\sin^{2}x+\\cos^{2}x',
  'y=\\sin^{-1}x',
  'y=\\cos^{-1}x',
  'y=\\tan^{-1}x',
  'y=\\sec^{-1}x',
  'y=\\sin^{-2}x',
  'y=\\arcsin\\left(x\\right)',
  'y=\\arccos x',
  'y=\\arctan x',
  'y=\\cot x',
  'y=\\csc x',
  'y=\\sec x',
  'y=\\sec x+\\csc x+\\cot x',
  'y=\\sinh x',
  'y=\\cosh x',
  'y=\\tanh x',
  'y=\\sinh x+\\cosh x-\\tanh x',
  'y=\\max\\left(x,0\\right)',
  'y=\\min\\left(x,1\\right)',
  'y=\\operatorname{pow}\\left(x,3\\right)',
  'y=\\operatorname{root}\\left(x,3\\right)',
  'y=\\operatorname{root}\\left(-8,x\\right)',
  'y=\\operatorname{abs}\\left(x\\right)',
  'y=\\operatorname{floor}\\left(x\\right)',
  'y=\\operatorname*{ceil}\\left(x\\right)',
  'y=\\mathrm{sqrt}\\left(x\\right)',
  'y=\\text{ln}\\left(x\\right)',
  'y=x^{0.5}',
  'y=x^{\\frac{1}{3}}',
  'y=\\left(-8\\right)^{x}',
  'y=x^23',
  'y=x^{23}',
  'y=2^{-x^{2}}',
  'y=-x^{2}',
  'y=--x',
  'y=-+-x',
  'y=\\sin\\left(\\frac{1}{x}\\right)',
  'y=x\\cdot\\sin x',
  'y=x\\times2',
  'y=3\\div x',
  'y=x\\ast x',
  'y=\\left(x+1\\right)\\left(x-1\\right)',
  'y=\\left\\lbrack x+1\\right\\rbrack^{2}',
  'y=\\left[x\\right]',
  'y=\\sin x\\cos x',
  'y=\\sin 2x',
  'y=2\\sin x+\\cos x',
  'y=x2',
  'y=2.5x',
  'y=.5x',
  'y=2.',
  'y=e',
  'y=\\pi',
  'y=\\pi x',
  'y=πx',
  'y=x−1',
  'y=x–1',
  'y=2·x',
  'y=2×x',
  'y=2⋅x',
  'y=\\displaystyle\\frac{1}{2}x',
  'y=x\\,+\\,1',
  'y=x\\;\\quad+\\qquad1',
  'y=\\mleft(x\\mright)^{2}',
  'y=\\big(x\\big)+\\Bigl(1\\Bigr)',
  'y=\\left(x\\right.',
  'y=\\left.x\\right|',
  'y=((x',
  'y=\\left(\\left(x+1',
  'y=\\left\\lvert x\\right\\rvert',
  'y=\\lvert x\\rvert',
  'y=\\vert x\\vert',
  'y=\\mid x\\mid',
  'y=||x|-1|',
  'y=x\\cdot 10^{400}',
  'y=10^{-400}x',
  ['y=x^{100}', LOOK, ASIDE],
  ['y=e^{x^{2}}', LOOK, FAR],
  'y=\\log_{1}x',
  'y=0x',
  'y=x/0',
  'y=0/0',
  'y=\\frac{x}{x}',
  'y=\\sqrt{-1}',
  'y=\\sqrt{x^{2}-4}',
  'y=\\ln\\left(\\sin x\\right)',
  'y=\\operatorname{root}\\left(x,2.5\\right)',
  ['y=x^{2}', NEAR, ASIDE],
  ['y=x', NEAR, FAR],
  // Restrictions.
  'y=x^{2}\\left\\lbrace 0\\le x\\le 2\\right\\rbrace',
  'y=\\sqrt{x}\\left\\lbrace 0\\le x\\le 4\\right\\rbrace',
  'y=x{0<=x<=4}',
  'y=x\\left\\lbrace x\\ge0\\right\\rbrace',
  'y=x\\left\\lbrace x<3\\right\\rbrace',
  'y=x\\left\\lbrace 2\\ge x\\right\\rbrace',
  'y=x\\left\\lbrace -1<x\\right\\rbrace',
  'y=x\\left\\lbrace 4>x>1\\right\\rbrace',
  'y=x\\{0<x<\\pi\\}',
  'y=x\\{x<1000000000005\\}',
  'y=x\\{x<0.1+0.2\\}',
  'y=x\\{-10<x<-9\\}',
  'y=x≤',
  'x^{2}\\left\\lbrace 0≤x≤1\\right\\rbrace',
  'y=\\frac{1}{x}\\{x>0\\}',
  // Implicit curves.
  'x^{2}+y^{2}=4',
  ['x^2+y^2=4', LOOK, NEAR],
  'x^{2}-y^{2}=1',
  'x^{2}-y^{2}=0',
  'xy=1',
  'xy=0',
  'y^{2}=x',
  'x=2',
  'x=y^{2}-1',
  'y=xy+1',
  'y=\\sin\\left(y\\right)+x',
  '\\sin x=\\cos y',
  'x^{2}+y^{2}=4\\left\\lbrace x>0\\right\\rbrace',
  '\\left(x-1\\right)^{2}+\\left(y+1\\right)^{2}=9',
  '\\frac{x^{2}}{4}+\\frac{y^{2}}{9}=1',
  'x^{3}+y^{3}=3xy',
  '\\frac{1}{y}=x',
  '\\left(x-y\\right)^{2}=0',
  'x^{2}+y^{2}=-1',
  '|x|+|y|=2',
  '\\max\\left(|x|,|y|\\right)=2',
  '\\tan\\left(y\\right)=x',
  '\\sqrt{x}+\\sqrt{y}=2',
  'x^{2}+y^{2}=0.0001',
  'e^{x}=y^{2}',
  '\\sin\\left(x^{2}+y^{2}\\right)=0.5',
  'y\\left(x\\right)=x',
  'x\\left(x\\right)=y',
  ['x^{2}+y^{2}=1000000', LOOK, FAR, ASIDE],
  'x=\\frac{1}{y}',
  'y^{2}=x^{3}-x',
  '\\lfloor x\\rfloor=\\lfloor y\\rfloor',
  // Rows refused, and why.
  '',
  ' ',
  'y',
  'y=',
  '=x',
  'y=x+',
  'y=2\\sin x+',
  'y=\\frac{1}{\\placeholder{}}',
  'y=\\frac{1}{',
  'y=x^',
  'y=|x',
  'y=\\sin',
  'y=\\sqrt[3]{x',
  'y=kx',
  'y=x+k',
  'y=ax+b',
  'y=mx+c',
  'y=a\\sin\\left(bx\\right)',
  'y=\\theta x',
  'y=x_{1}',
  'y=A',
  'y=x+A_{1}',
  'y=x=2',
  'y<x+2',
  'y>=x^{2}',
  'y\\le x',
  'x>1',
  'A=\\left(1,2\\right)',
  'P_{1}=\\left(0,0\\right)',
  'P_{12345678901234567890X}=(1,2)',
  '\\left(1,2\\right)',
  '(1,2,3)',
  '(1,k)',
  'A=(x,1)',
  'A=x',
  'A_1=2',
  '\\operatorname{circle}\\left(A,3\\right)',
  'circle(A, -1)',
  'circle(A, 0)',
  'circle(1,2)',
  'circle(A)',
  'circle(A, k)',
  '\\operatorname{segment}\\left(A,B\\right)',
  'segment(A)',
  'segment(A, 2)',
  'polygon(A,B)',
  'polygon(A,B,C,D)',
  'angle(A,B,C)',
  'line(A,B)\\{x>0\\}',
  'y=line(x)',
  'y=\\operatorname{segment}\\left(x\\right)',
  'y=\\max\\left(x\\right)',
  'y=\\sin\\left(x,2\\right)',
  'y=\\log\\left(x,2,3\\right)',
  'y=\\operatorname{pow}\\left(x\\right)',
  'y=\\left(1,2\\right)',
  'y=\\operatorname{abs}\\left(\\left(1,2\\right)\\right)',
  'y=x\\left\\lbrace 1<x<0\\right\\rbrace',
  'y=x\\left\\lbrace 1<x<1\\right\\rbrace',
  'y=x\\left\\lbrace x\\right\\rbrace',
  'y=x\\left\\lbrace 0<x>1\\right\\rbrace',
  'y=x\\left\\lbrace 0<y<1\\right\\rbrace',
  'y=x\\left\\lbrace 0<x<y\\right\\rbrace',
  'y=x\\left\\lbrace 0<x<k\\right\\rbrace',
  'y=x\\left\\lbrace x<\\right\\rbrace',
  'y=x\\left\\lbrace 0<x<1/0\\right\\rbrace',
  'y=x\\left\\lbrace 0<x<\\max(1)\\right\\rbrace',
  'y=x\\}',
  '\\{0<x<1\\}',
  'y=x\\%',
  'y=x\\\\',
  'y=x\\',
  'y=x\\_',
  'y=x_{a+b}',
  'y=x_',
  'y=.',
  'y=x;',
  'y=x)',
  'y=x 😀',
  'y=é',
  'y=\\toString',
  'y=1\\toString',
  'y=x\\constructor',
  'y=\\valueOf x',
  'y=\\left\\toString x',
  'y=A_{\\toString}',
  'y=x_{1\\hasOwnProperty}',
  'y=\\left',
  'y=\\left\\,x',
  'y=2\\operatorname{foo}',
  'y=x^^2',
  'y=x^(2)',
  'y=x^{(2)}',
  'y=\\frac12x',
  'y=\\frac{1}2',
  'y=\\sqrt2x',
  'y=\\sqrt[3]8x',
  'y=x_{b_c}',
  'y=sinx',
  'y=arcsinx',
  'y=asinx',
  'y=spin',
  'y=pix',
  'y=xpi',
  'y=coshx',
  'y=lnx',
  'y=minx',
  'y=sectorx',
  'y=\\log _2x',
  'y=\\log_{x}2',
  'y=\\lfloor x',
  'y=x\\rfloor',
  'y=\\left|x\\right|\\left|x\\right|',
  'y=2|x||x|',
  'y=|x|x|',
  '1=1',
  '1=2',
  'x=x',
  'pi=x',
  'e=x',
  'y=y',
];

/** The message keys a row is refused by, with the value a message names. */
const KEYS: [string, (value: string) => string][] = [
  ['unreadable', () => m.question_ui_graph_row_unreadable()],
  ['not_yet', () => m.question_ui_graph_row_not_yet()],
  ['needs_number', () => m.question_ui_graph_row_needs_number()],
  ['domain', () => m.question_ui_graph_row_domain()],
  ['domain_order', () => m.question_ui_enter_a_valid_function_domain()],
  ['name_too_long', () => m.question_ui_graph_row_name_too_long()],
  ['circle', () => m.question_ui_graph_row_circle()],
  ['radius', () => m.question_ui_select_a_center_and_a_positive_radius()],
  ['undefined', (name) => m.question_ui_graph_row_undefined({ name })],
  ['points', (command) => m.question_ui_graph_row_points({ command })],
];

/** A refusal's key, and what its message names; an unfinished row's message
 * is empty. */
function refusal(message: string): string[] {
  if (!message) return ['unfinished'];
  const MARK = '\u0000';
  for (const [key, text] of KEYS) {
    const [before, after] = text(MARK).split(MARK);
    if (after === undefined) {
      if (message === before) return [key];
    } else if (message.startsWith(before) && message.endsWith(after))
      return [key, message.slice(before.length, message.length - after.length)];
  }
  throw new Error(`no key for "${message}"`);
}

/** JSON has no infinities: they are written as strings, and -0 as 0. */
const number = (value: number): number | string =>
  Number.isFinite(value) ? value || 0 : String(value);

export type RowCase = {
  latex: string;
  /** The key and value of the refusal, or the shape and restriction read. */
  read: string[] | { domain: (number | string)[] | null; shape: string };
  /** Each look's runs, each run's points flattened, x then y. */
  draws: { frame: number[]; runs: number[][]; view: number[] }[];
};

function rowCase(latex: string, looks: Look[]): RowCase {
  let read: ReturnType<typeof readExpression>;
  try {
    read = readExpression(latex);
  } catch (error) {
    if (!(error instanceof RowError)) throw error;
    return { draws: [], latex, read: refusal(error.message) };
  }
  return {
    draws: looks.map(({ frame: [w, h], view: [left, top, ppu] }) => ({
      frame: [w, h],
      runs: expressionRuns(
        { latex },
        { h, w, x: 0, y: 0 },
        { left, ppuX: ppu, ppuY: ppu, top }
      ).map((run) => run.flat().map((v) => number(v) as number)),
      view: [left, top, ppu],
    })),
    latex,
    read: {
      domain: read.domain?.map(number) ?? null,
      shape: read.kind,
    },
  };
}

/** Plain-text terms JessieCode was held to (functions.test.ts), as rows. */
const WRITTEN: Partial<Record<string, string>> = {
  'x^0.5': 'x^{0.5}',
  'x^1.5': 'x^{1.5}',
};

export function rowResults(): RowCase[] {
  const terms = captured.rows.map(({ term }) => WRITTEN[term] ?? term);
  return [...ROWS, ...new Set(terms)].map((row) =>
    typeof row === 'string'
      ? rowCase(row, [LOOK])
      : rowCase(row[0], row.slice(1) as Look[])
  );
}

/** The results as results.jsonl holds them: a case a line, which the
 * formatter leaves as written. */
export const resultsText = (cases: RowCase[]) =>
  `${cases.map((row) => JSON.stringify(row)).join('\n')}\n`;
