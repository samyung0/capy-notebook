import { POLYGON_SHAPES } from '@blocksuite/affine/model';
import { expect, it } from 'vitest';
import * as Y from 'yjs';
import { type Keyed, keyedElements } from '@/features/graph/keyed';
import { POLYGON_CORNERS } from '@/features/graph/shapeKinds';
import { m } from '@/i18n';
import { fromBase64, toBase64 } from './base64';
import {
  keyedMap,
  SAVED,
  withCanvasBlock,
  withElements,
  withPageProps,
} from './boardFixture';
import { BoardLoadError } from './boardLoad';
import { drawBoardPreview } from './boardPreview';
import { encodeStrokePoints } from './strokePoints';

const SIZE = { height: 120, width: 180 };
const SVG_HEAD = /^<svg [^>]*width="180" height="120"/;
const BLUE_POLYGON =
  /<path d="M[^"]*L[^"]*L[^"]*L[^"]*L[^"]*Z" fill="none" stroke="#1971c2"/;
const OWN_TRIANGLE =
  /<path d="M0 700L100 700L25 600Z" fill="none" stroke="#1971c2"/;
const RED_STROKE = /<path d="([^"]*)" stroke="#e03131"/;
const INLINE_NOTE_TEXT = /<tspan x="0" [^>]*>Osmosis/;
const TURNED_NOTE = /transform="rotate\(30 100 20\)"/;
const PLANE_CARD = /<svg x="0" y="600" width="300" height="200" viewBox="/;
const INK_STROKE = /<path d="M[^"]*" fill="none" stroke="#000"/;
const AREA_CLIP =
  /<clipPath id="area"><rect x="1000" y="500" width="1920" height="1200"\/><\/clipPath>/;
const FAR_LABEL = />Far</;
const AREA_HEAD = /^<svg [^>]*width="180" height="113"/;
const CARD_NOTE_BOX =
  /<rect [^>]*rx="16" fill="#fff" fill-opacity="0.5" stroke="#e6e6e6"/;
const RED_SLICE = /<path d="M[^"]*A[^"]*Z" fill="#e03131"\/>/;
const FIGURE_HEAD = /^<svg [^>]*width="180" height="44"/;
/** The marks over the square's figure, 40 of room round it. */
const FAR_MARKS = /<svg x="1960" y="-40" width="330" height="180"/;
const TURNED_FIGURE_HEAD = /^<svg [^>]*width="180" height="58"/;
/** The marks over a polygon's figure reaching 200 right, 40 of room round it. */
const FRAMED_MARKS = /<svg x="1960" y="-40" width="280" height="180"/;

/** A keyed list stored in the reverse of its order keys, so only the keys put it
 * right. */
function backwards<E extends Keyed>(list: E[]) {
  const map = new Y.Map<unknown>();
  for (const [id, entry] of Object.entries(keyedElements(list)).reverse())
    map.set(id, entry);
  return map;
}

it('draws the plane card, its marks and its axes', () => {
  const svg = drawBoardPreview(SAVED, SIZE, 'question');
  expect(svg).toMatch(SVG_HEAD);
  expect(svg).toContain('stroke="#6f6f6c"');
});

it("draws a plane's elements as the graph engine does, in the card's place", () => {
  const svg = drawBoardPreview(
    toBase64(
      withElements({
        elements: keyedMap([
          {
            coords: [
              [0, 0],
              [2, 2],
            ],
            id: 'l',
            type: 'polyline',
          },
          {
            coords: [1, 0],
            id: 'p',
            labelOffset: [20, -20],
            name: 'A',
            type: 'point',
          },
        ]),
        ppu: 30,
        type: 'plane',
        x0: -5,
        xywh: '[0,600,300,200]',
        y0: 5,
      })
    ),
    SIZE,
    'question'
  );
  expect(svg).toMatch(PLANE_CARD);
  // Half scale inside the SVG. The name starts at (90 + 6, 75 - 4).
  expect(svg).toContain('x="106" y="61"');
  expect(svg).toMatch(INK_STROKE);
});

it("draws a chart's bars and a pie's filled slice from their keyed lists", () => {
  const chart = (fields: Record<string, unknown>) =>
    drawBoardPreview(
      toBase64(
        withElements({
          axisMax: 10,
          axisStep: 2,
          bars: keyedMap([]),
          labels: keyedMap([]),
          spokes: keyedMap([]),
          type: 'chart',
          xywh: '[0,600,300,200]',
          ...fields,
        })
      ),
      SIZE,
      'question'
    );
  const bars = chart({
    bars: backwards([
      { fill: '#e03131', id: 'a', label: 'Mon', value: 4 },
      { fill: '#1971c2', id: 'b', label: 'Tue', value: 8 },
    ]),
    kind: 'bar',
  });
  expect(bars.indexOf('fill="#e03131"')).toBeLessThan(
    bars.indexOf('fill="#1971c2"')
  );
  const pie = chart({
    kind: 'pie',
    spokes: keyedMap([
      { angle: 0, arcs: 2, id: 's' },
      { angle: 90, arcs: 2, fill: '#e03131', id: 't' },
    ]),
  });
  expect(pie).toMatch(RED_SLICE);
  // A right angle in the first quarter, two arcs round the other three.
  expect(pie).toContain('M150 88L162 88 162 100');
  expect(pie).toContain('A17.2 17.2 0 1 1 150 82.8');
  expect(pie).toContain('A21.1 21.1 0 1 1 150 78.9');
});

it('keeps a long stroke to what the preview can show', () => {
  const points = Array.from({ length: 2000 }, (_, i) => [i / 4, (i % 50) / 4]);
  const svg = drawBoardPreview(
    toBase64(
      withElements({
        color: '#e03131',
        lineWidth: 4,
        points: encodeStrokePoints(points),
        type: 'brush',
        xywh: '[0,600,500,20]',
      })
    ),
    SIZE,
    'question'
  );
  const stroke = svg.match(RED_STROKE)?.[1] ?? '';
  expect(stroke.split('L').length).toBeLessThan(400);
});

it('opens and draws a highlighter stroke', () => {
  const svg = drawBoardPreview(
    toBase64(
      withElements({
        color: '#84cfff4d',
        lineWidth: 22,
        points: encodeStrokePoints([
          [0, 0],
          [80, 10],
        ]),
        type: 'highlighter',
        xywh: '[0,600,80,10]',
      })
    ),
    SIZE,
    'question'
  );
  expect(svg).toContain('stroke="#84cfff4d"');
});

it('draws a connector saved before the board placed it, between its ends', () => {
  const svg = drawBoardPreview(
    toBase64(
      withElements(
        {
          id: 'box',
          shapeType: 'rect',
          strokeColor: '#000000',
          type: 'shape',
          xywh: '[900,0,100,50]',
        },
        {
          mode: 2,
          source: { id: 'box', position: [0.5, 1] },
          stroke: '#1971c2',
          strokeStyle: 'dot',
          strokeWidth: 3,
          target: { position: [950, 300] },
          type: 'connector',
        }
      )
    ),
    SIZE,
    'question'
  );
  expect(svg).toContain('stroke="#1971c2"');
  expect(svg).toContain('stroke-dasharray="1 23.33"');
});

// A placed quiz or set draws as text, as a note card does: the runner itself is
// only on the canvas (Epo 2026-11-09).
it('draws a placed quiz card with its title and kind', () => {
  const svg = drawBoardPreview(
    toBase64(
      withCanvasBlock('affine:embed-capy-material', {
        kind: 'quiz',
        materialId: 'qz_1',
        title: 'Cell cycle',
        xywh: '[0,0,360,420]',
      })
    ),
    SIZE,
    'workspace'
  );
  expect(svg).toContain('Cell cycle');
  expect(svg).toContain(m.drawing_board_quiz());
});

it('refuses a board that does not check out', () => {
  expect(() => drawBoardPreview('AAAA', SIZE, 'question')).toThrow(
    BoardLoadError
  );
});

it('draws a polygon shape from the corners the board draws it with', () => {
  expect(POLYGON_CORNERS).toEqual(POLYGON_SHAPES);
  const svg = drawBoardPreview(
    toBase64(
      withElements({
        shapeType: 'pentagon',
        strokeColor: '#1971c2',
        type: 'shape',
        xywh: '[0,600,100,100]',
      })
    ),
    SIZE,
    'question'
  );
  expect(svg).toMatch(BLUE_POLYGON);
});

it('draws a `polygon` shape from its own corners (Epo 2026-12-06, N1)', () => {
  const svg = drawBoardPreview(
    toBase64(
      withElements({
        corners: [
          [0, 1],
          [1, 1],
          [0.25, 0],
        ],
        shapeType: 'polygon',
        strokeColor: '#1971c2',
        type: 'shape',
        xywh: '[0,600,100,100]',
      })
    ),
    SIZE,
    'question'
  );
  expect(svg).toMatch(OWN_TRIANGLE);
});

it('frames a shape by its figure, a mark far past its box drawn', () => {
  // The plane card fills 0 to 820; the square's mark is two boxes right of
  // its middle, at 2,250.
  const svg = drawBoardPreview(
    toBase64(
      withElements({
        marks: keyedMap([
          { at: [2, 0], id: 'f', shape: 'rect', type: 'point' },
        ]),
        shapeType: 'rect',
        strokeWidth: 2,
        type: 'shape',
        xywh: '[2000,0,100,100]',
      })
    ),
    SIZE,
    'workspace',
    true
  );
  // 2,290 by 560 with its margin and the names' room, 180 wide.
  expect(svg).toMatch(FIGURE_HEAD);
  expect(svg).toMatch(FAR_MARKS);
});

it("draws a square's marks on the polygon a dragged corner made it, on the square's box (F1)", () => {
  // The square was the polygon's right half: two of its boxes right of its
  // middle is 150 right of the polygon's, at 2,200.
  const svg = drawBoardPreview(
    toBase64(
      withElements({
        corners: [
          [0, 1],
          [1, 1],
          [1, 0],
          [0, 0],
        ],
        from: 'rect',
        marks: keyedMap([
          { at: [2, 0], id: 'f', shape: 'rect', type: 'point' },
        ]),
        marksFrame: [0.5, 0, 0.5, 1],
        shapeType: 'polygon',
        strokeWidth: 2,
        type: 'shape',
        xywh: '[2000,0,100,100]',
      })
    ),
    SIZE,
    'workspace',
    true
  );
  expect(svg).toMatch(FRAMED_MARKS);
});

it('frames a turned shape by its figure as turned', () => {
  // Turned a quarter round its middle (2,050, 450), the mark two boxes right
  // of it draws two boxes below, at 650, past the plane card's 520.
  const svg = drawBoardPreview(
    toBase64(
      withElements({
        marks: keyedMap([
          { at: [2, 0], id: 'f', shape: 'rect', type: 'point' },
        ]),
        rotate: 90,
        shapeType: 'rect',
        strokeWidth: 2,
        type: 'shape',
        xywh: '[2000,400,100,100]',
      })
    ),
    SIZE,
    'workspace',
    true
  );
  // 2,140 by 690 with its margin and the names' room, 180 wide.
  expect(svg).toMatch(TURNED_FIGURE_HEAD);
});

/** The saved board with a note on the page: `background`, its style and any other
 * props (`rotate`). */
function withNote(
  background: string,
  style: Record<string, unknown>,
  props: Record<string, unknown> = {}
) {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, fromBase64(SAVED));
  const blocks = doc.getMap<Y.Map<unknown>>('blocks');
  const page = [...blocks.values()].find(
    (block) => block.get('sys:flavour') === 'affine:page'
  );
  if (!page) throw new Error('the saved board has no page');
  const block = (id: string, flavour: string, props: object) => {
    const map = new Y.Map<unknown>();
    map.set('sys:id', id);
    map.set('sys:flavour', flavour);
    map.set('sys:children', new Y.Array());
    for (const [key, value] of Object.entries(props))
      map.set(`prop:${key}`, value);
    blocks.set(id, map);
    return map;
  };
  // BlockSuite keeps a block's objects as maps.
  const edgeless = new Y.Map<unknown>();
  const styles = new Y.Map<unknown>();
  for (const [key, value] of Object.entries(style)) styles.set(key, value);
  edgeless.set('style', styles);
  const note = block('note', 'affine:note', {
    background,
    displayMode: 'both',
    edgeless,
    index: 'a1',
    xywh: '[0,0,200,40]',
    ...props,
  });
  block('para', 'affine:paragraph', {
    text: new Y.Text('Osmosis'),
    type: 'text',
  });
  (note.get('sys:children') as Y.Array<string>).push(['para']);
  (page.get('sys:children') as Y.Array<string>).push(['note']);
  return toBase64(Y.encodeStateAsUpdate(doc));
}

// The list card reads which blocks sit on the canvas once per preview (review
// 2026-12-11): read per block, a note of 5,000 paragraphs took 3.5 s on that
// alone.
it('draws a note of 5,000 paragraphs in linear time', () => {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, fromBase64(withNote('transparent', {})));
  const blocks = doc.getMap<Y.Map<unknown>>('blocks');
  const note = blocks.get('note');
  if (!note) throw new Error('the board has no note');
  const ids = Array.from({ length: 5000 }, (_, i) => `line${i}`);
  doc.transact(() => {
    for (const id of ids) {
      const map = new Y.Map<unknown>();
      map.set('sys:id', id);
      map.set('sys:flavour', 'affine:paragraph');
      map.set('sys:children', new Y.Array());
      map.set('prop:text', new Y.Text('Line'));
      map.set('prop:type', 'text');
      blocks.set(id, map);
    }
    (note.get('sys:children') as Y.Array<string>).push(ids);
  });
  const saved = toBase64(Y.encodeStateAsUpdate(doc));
  const start = performance.now();
  const svg = drawBoardPreview(saved, SIZE, 'workspace');
  // About 0.1 s here; per block it was 3.5 s.
  expect(performance.now() - start).toBeLessThan(1000);
  expect(svg).toContain('>Osmosis<');
});

// P1/I1 (Epo 2026-11-13): an inline note is its text alone, a card its padded box
// with its corner and edge.
it('draws an inline note as text and a card with its corner and edge', () => {
  const inline = drawBoardPreview(
    withNote('transparent', { borderStyle: 'none', shadowType: '' }),
    SIZE,
    'workspace'
  );
  // At the note's own left: no card padding.
  expect(inline).toMatch(INLINE_NOTE_TEXT);
  const card = drawBoardPreview(
    withNote('#fff', {
      borderRadius: 16,
      borderStyle: 'none',
      shadowType: '--affine-note-shadow-box',
    }),
    SIZE,
    'workspace'
  );
  expect(card).toMatch(CARD_NOTE_BOX);
});

// A note turns about its middle (Epo 2026-11-13, F1; vendor local change 56).
it('draws a turned note turned about its middle', () => {
  const svg = drawBoardPreview(
    withNote(
      'transparent',
      { borderStyle: 'none', shadowType: '' },
      {
        rotate: 30,
      }
    ),
    SIZE,
    'workspace'
  );
  expect(svg).toMatch(TURNED_NOTE);
});

// Epo 2026-11-23: a question board's pictures are its answer area exactly,
// where the board keeps it; a workspace canvas shows everything.
it('frames a question board to its answer area, and a canvas to everything', () => {
  const board = withElements(
    {
      color: '#e03131',
      lineWidth: 4,
      points: encodeStrokePoints([
        [0, 0],
        [50, 25],
      ]),
      type: 'brush',
      xywh: '[1100,600,50,25]',
    },
    {
      fontSize: 24,
      id: 'far',
      index: 'z9',
      text: new Y.Text('Far'),
      type: 'text',
      xywh: '[3000,0,80,30]',
    }
  );
  const saved = toBase64(withPageProps(board, { area: [1000, 500] }));
  const question = drawBoardPreview(saved, SIZE, 'question', true);
  // The area fills the picture: 180 wide at the area's 1,920 × 1,200.
  expect(question).toMatch(AREA_HEAD);
  expect(question).toMatch(AREA_CLIP);
  expect(question).toMatch(RED_STROKE);
  expect(question).not.toMatch(FAR_LABEL);
  expect(drawBoardPreview(toBase64(board), SIZE, 'workspace')).toMatch(
    FAR_LABEL
  );
});
