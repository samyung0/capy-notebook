import { readFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { toBase64 } from './base64';
import { keyedMap, withCanvasBlock, withElements } from './boardFixture';
import { drawBoardPreview } from './boardPreview';

// KaTeX lays formulas out in a DOM and text is measured on a canvas; neither is here.
const { formulaAt } = vi.hoisted(() => ({
  formulaAt: vi.fn(() => ({
    h: 20,
    steps: [
      {
        color: '#000',
        font: 'italic 400 24px KaTeX_Math',
        kind: 'text' as const,
        text: 'x',
        x: 2,
        y: 16,
      },
    ],
    w: 40,
  })),
}));
vi.mock('@/features/graph/formula', async (original) => ({
  ...(await original<object>()),
  formulaAt,
}));
vi.mock('@/features/graph/svg', async (original) => ({
  ...(await original<object>()),
  canvasMeasure: (_font: string, text: string) => text.length * 7,
}));

const SIZE = { height: 300, width: 400 };
const KATEX_GLYPH = /font-family="KaTeX_Math"[^>]*>x</g;
const PLANE_LABEL = />Area = 12</;
const CARD_SOURCE = />\\frac\{1\}\{2\}bh</;
const EMOJI = /fill="[^"n]+" stroke="none">😀<\/text>/;
const BRANCH_CURVE = /<path d="M[^"]*C[^"]*" stroke="#929292"/;

const BOARD = toBase64(
  withElements(
    {
      elements: keyedMap([
        { coords: [0, 1], id: 't', text: 'Area = 12', type: 'text' },
        { coords: [2, 3], id: 'f', latex: 'x^2', type: 'formula' },
      ]),
      index: 'b1',
      ppu: 30,
      type: 'plane',
      x0: -5,
      xywh: '[0,600,320,240]',
      y0: 4,
    },
    {
      index: 'b2',
      latex: '\\frac{1}{2}bh',
      type: 'formula',
      xywh: '[400,600,160,60]',
    },
    {
      index: 'b3',
      marks: keyedMap([
        {
          coords: [0, 0],
          id: 'l',
          shape: 'triangle',
          text: 'Side h',
          type: 'text',
        },
      ]),
      shapeType: 'triangle',
      type: 'shape',
      xywh: '[600,600,200,200]',
    }
  )
);
const SHAPE_LABEL = />Side h</;

// D9 (Epo 2026-12-05): the MCP viewer draws plane labels and formulas, and formula
// cards as math.
it('draws plane labels and formulas, and formula cards as math, with detail', () => {
  const refresh = () => undefined;
  const svg = drawBoardPreview(BOARD, SIZE, 'workspace', true, { refresh });
  expect(svg).toMatch(PLANE_LABEL);
  // The plane's formula and the card's.
  expect(svg.match(KATEX_GLYPH)).toHaveLength(2);
  expect(svg).not.toMatch(CARD_SOURCE);
  expect(formulaAt).toHaveBeenCalledWith('x^2', refresh);
  expect(formulaAt).toHaveBeenCalledWith('\\frac{1}{2}bh', refresh);
});

// Epo 2026-12-07: the viewer draws a shape's labels too.
it("draws a shape's labels with detail and leaves them out by default", () => {
  expect(
    drawBoardPreview(BOARD, SIZE, 'workspace', true, {
      refresh: () => undefined,
    })
  ).toMatch(SHAPE_LABEL);
  expect(drawBoardPreview(BOARD, SIZE, 'workspace', true)).not.toMatch(
    SHAPE_LABEL
  );
});

it('leaves plane labels and formulas out and shows a card its LaTeX by default', () => {
  const svg = drawBoardPreview(BOARD, SIZE, 'workspace', true);
  expect(svg).not.toMatch(PLANE_LABEL);
  expect(svg).not.toMatch(KATEX_GLYPH);
  expect(svg).toMatch(CARD_SOURCE);
});

// An agent's board holds every kind it may add (board_agent's fixture).
const { boards } = JSON.parse(
  readFileSync(
    new URL(
      '../../../collaboration-rs/crates/server/fixtures/agent-boards.json',
      import.meta.url
    ),
    'utf8'
  )
) as { boards: { name: string; state: string }[] };

it("draws link cards, emoji and mind maps' lines with detail", () => {
  const svg = drawBoardPreview(boards[0].state, SIZE, 'workspace', true, {
    refresh: () => undefined,
  });
  expect(svg).toContain('>www.youtube.com/watch?v=dQw4w9WgXcQ<');
  expect(svg).toMatch(EMOJI);
  expect(svg).toMatch(BRANCH_CURVE);
});

// Commit 08a857dd9 (Epo 2026-12-10): a KLIPY GIF draws nothing, not even a grey
// box. The list card never places a picture card (its row's `card`); the MCP
// viewer places it and draws an emoji only. A pasted picture stays a grey box.
it('draws nothing for a KLIPY GIF, in the list card or the viewer', () => {
  const GREY_BOX = 'fill="#f1f1ef"';
  const preview = (flavour: string, props: Record<string, unknown>) => {
    const saved = toBase64(withCanvasBlock(flavour, props));
    return [
      drawBoardPreview(saved, SIZE, 'workspace', true),
      drawBoardPreview(saved, SIZE, 'workspace', true, {
        refresh: () => undefined,
      }),
    ];
  };
  for (const svg of preview('affine:embed-capy-picture', {
    kind: 'klipy',
    label: 'Hello',
    ref: 'https://static.klipy.com/ii/a/b.webp',
  }))
    expect(svg).not.toContain(GREY_BOX);
  for (const svg of preview('affine:image', { sourceId: 'hash1' }))
    expect(svg).toContain(GREY_BOX);
});
