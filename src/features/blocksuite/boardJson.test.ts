import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import * as Y from 'yjs';
import { DRAWING_BOARD_MAX } from '@/api/limits.generated';
import { boardFirstState } from './boardFirstState';
import {
  type BoardJson,
  boardFromJson,
  boardJsonBytes,
  boardJsonToDoc,
  boardToJson,
  docToBoardJson,
  keyOrder,
} from './boardJson';

/** The corpus collab's `board_json.rs` reads too. */
const CORPUS = new URL(
  '../../../collaboration-rs/crates/server/fixtures/board-json/',
  import.meta.url
);
const text = (name: string) => readFileSync(new URL(name, CORPUS), 'utf8');
const read = (name: string) => JSON.parse(text(name)) as BoardJson;
const corpusNames = () =>
  readdirSync(CORPUS).filter((name) => name.endsWith('.json'));

const BETWEEN_TOKENS = /("(?:\\.|[^"\\])*")|\s+/g;
/** A JSON text with the whitespace between its tokens taken out. */
const compact = (json: string) =>
  json.replace(BETWEEN_TOKENS, (_, quoted?: string) => quoted ?? '');

// `WRITE_BOARD_JSON=1` rewrites the files this side makes for collab's test:
// the first state's JSON and `every-kind.ydoc`, the corpus board as built here.
if (process.env.WRITE_BOARD_JSON === '1') {
  writeFileSync(
    new URL('first-state.json', CORPUS),
    `${JSON.stringify(boardToJson(boardFirstState()), null, 2)}\n`
  );
  writeFileSync(
    new URL('every-kind.ydoc', CORPUS),
    boardFromJson(read('every-kind.json'))
  );
}

it('round-trips every corpus board, keys in byte order', () => {
  const names = corpusNames();
  expect(names.length).toBeGreaterThan(1);
  for (const name of names) {
    const board = read(name);
    const doc = boardJsonToDoc(board);
    expect(JSON.stringify(docToBoardJson(doc)), name).toBe(
      JSON.stringify(board)
    );
    // Built under client 1 alone, the first state's.
    expect([...Y.decodeStateVector(Y.encodeStateVector(doc)).keys()]).toEqual([
      1,
    ]);
  }
});

// Collab's `board_json.rs` holds its writer to the same text: keys in
// JavaScript's order, numbers as JavaScript writes them
// (`keys-and-numbers.json`, written by this converter).
it('writes every corpus board as its file’s text', () => {
  for (const name of corpusNames()) {
    const written = JSON.stringify(boardToJson(boardFromJson(read(name))));
    expect(written, name).toBe(compact(text(name)));
  }
});

it('orders keys as JavaScript and collab do', () => {
  expect(
    ['😀', 'b', '10', '～', '9', '01', '4294967295'].sort(keyOrder)
  ).toEqual(['9', '10', '01', '4294967295', 'b', '～', '😀']);
});

it('reads back a plain object named as a tag', () => {
  const doc = boardJsonToDoc(read('keys-and-numbers.json'));
  const block = doc.getMap<Y.Map<unknown>>('blocks').get('b');
  expect(block?.get('prop:tagged')).toEqual({ $text: 'x' });
  expect(docToBoardJson(doc).blocks.b['prop:tagged']).toEqual({
    $plain: { $text: 'x' },
  });
});

// The fastest of three runs, so a busy machine does not fail it: the old
// quadratic build took about 90 s for such a list, this one about 50 ms.
it('converts a long list at the cap quickly, both ways', () => {
  const [head, tail] = ['{"blocks":{"b":{"k":{"$array":[', ']}}}}'];
  for (const item of ['0', '{"$map":{}}']) {
    const count = Math.floor(
      (DRAWING_BOARD_MAX - head.length - tail.length) / (item.length + 1)
    );
    const board = JSON.parse(
      `${head}${new Array(count).fill(item).join(',')}${tail}`
    ) as BoardJson;
    let took = Number.POSITIVE_INFINITY;
    let back: BoardJson | undefined;
    for (let run = 0; run < 3; run++) {
      const started = performance.now();
      back = boardToJson(boardFromJson(board));
      took = Math.min(took, performance.now() - started);
    }
    expect(back).toEqual(board);
    expect(took, `${count} × ${item}: ${took} ms`).toBeLessThan(1000);
  }
});

it('reads the editor’s first state as the corpus has it', () => {
  expect(boardToJson(boardFirstState())).toEqual(read('first-state.json'));
});

it('builds one document from one JSON, the one collab reads', () => {
  const board = read('every-kind.json');
  const built = boardFromJson(board);
  expect(Buffer.from(built).equals(Buffer.from(boardFromJson(board)))).toBe(
    true
  );
  const fixture = readFileSync(new URL('every-kind.ydoc', CORPUS));
  expect(Buffer.from(built).equals(fixture)).toBe(true);
  expect(boardToJson(built)).toEqual(board);
});

it('keeps what the editor stores: points as bytes, formats, embeds', () => {
  const doc = boardJsonToDoc(read('every-kind.json'));
  const blocks = doc.getMap<Y.Map<unknown>>('blocks');
  const holder = blocks.get('surface')?.get('prop:elements') as Y.Map<unknown>;
  const elements = holder.get('value') as Y.Map<Y.Map<unknown>>;
  expect(elements.get('brush')?.get('points')).toBeInstanceOf(Uint8Array);
  expect(elements.get('brush')?.get('color')).toEqual({
    dark: '#ffffff',
    light: '#000000',
  });
  const text = blocks.get('para')?.get('prop:text') as Y.Text;
  expect(text.toDelta()).toContainEqual({
    attributes: { latex: String.raw`\frac{1}{2}bh` },
    insert: ' ',
  });
});

it('counts a board by its compact UTF-8 bytes', () => {
  const board = {
    blocks: { b: { 'prop:text': { $text: [{ insert: '面' }] } } },
  } as unknown as BoardJson;
  expect(boardJsonBytes(board)).toBe(JSON.stringify(board).length + 2);
});

it('refuses a tag inside a plain value', () => {
  expect(() =>
    boardFromJson({
      blocks: { b: { k: [{ $map: {} }] } },
    } as unknown as BoardJson)
  ).toThrow('a plain value holds a tagged value');
});
