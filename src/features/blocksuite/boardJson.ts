import * as Y from 'yjs';
import { fromBase64, toBase64 } from './base64';

/* Board JSON (todo-canvas-picture-renderer.md §13.1, Epo 2026-12-12): a board
 * the server keeps is its Yjs document's `blocks` root written out as JSON,
 * nothing dropped. The twin of collab's `board_agent/board_json.rs`; both read
 * and write the corpus in `collaboration-rs/crates/server/fixtures/board-json`,
 * and write a board as the same text (`JSON.stringify` here).
 *
 * `{blocks: {<block id>: {<key>: <value>}}}`: each value of `blocks` is a
 * block's map, and a value inside a Yjs map or array is `{$map: {…}}` a Y.Map,
 * `{$array: […]}` a Y.Array, `{$text: delta}` a Y.Text (Yjs's delta),
 * `{$bytes: base64}` binary content (a stroke's points), or else a plain value.
 * A plain object whose only key is one of these tags, `$plain` included, is
 * written inside `{$plain: …}`, so it reads back as itself. Keys come in
 * JavaScript's order (`keyOrder`); an undefined value is left out.
 *
 * The board code keeps working on Yjs: a board is converted only as it comes
 * from the server (`boardFromJson`) and as it goes to it (`boardToJson`). */

type Json = boolean | null | number | string | Json[] | { [key: string]: Json };

export type BoardJson = { blocks: Record<string, Record<string, Json>> };

const TAGS = new Set(['$map', '$array', '$text', '$bytes', '$plain']);

/** The most items pushed onto a new Y.Array at once (`built`). */
const PUSH_PART = 10_000;

/** The client id a board is built under: the first state's, which no user is
 * assigned. */
const BUILDER = 1;

const ARRAY_INDEX = /^(?:0|[1-9]\d*)$/;

/** An array index (`"0"` to `"4294967294"`), which an object holds first. */
const arrayIndex = (key: string) =>
  ARRAY_INDEX.test(key) && Number(key) < 4_294_967_295 ? Number(key) : -1;

const surrogate = (unit: number) => unit >= 0xd8_00 && unit <= 0xdf_ff;

/** JavaScript's order of an object's keys, the order `JSON.stringify` writes
 * them in: array indices first by their number, then the rest by their UTF-8
 * bytes (their code points: a character past U+FFFF, a surrogate pair here,
 * comes after every other), as collab's `key_order`. */
export function keyOrder(a: string, b: string) {
  const [x, y] = [arrayIndex(a), arrayIndex(b)];
  if (x >= 0 || y >= 0) return x < 0 ? 1 : y < 0 ? -1 : x - y;
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const [p, q] = [a.charCodeAt(i), b.charCodeAt(i)];
    if (p !== q)
      return surrogate(p) === surrogate(q) ? p - q : surrogate(p) ? 1 : -1;
  }
  return a.length - b.length;
}

function sortedObject(entries: [string, Json][]) {
  entries.sort(([a], [b]) => keyOrder(a, b));
  return Object.fromEntries(entries) as { [key: string]: Json };
}

function plainJson(value: unknown): Json {
  if (value === null || value === undefined) return null;
  if (value instanceof Uint8Array) throw new Error('a plain value holds bytes');
  if (Array.isArray(value)) return value.map(plainJson);
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).flatMap(
      ([key, item]) =>
        item === undefined ? [] : [[key, plainJson(item)] as [string, Json]]
    );
    const object = sortedObject(entries);
    return entries.length === 1 && TAGS.has(entries[0][0])
      ? { $plain: object }
      : object;
  }
  return value as Json;
}

function mapJson(map: Y.Map<unknown>) {
  const entries: [string, Json][] = [];
  for (const [key, value] of map.entries()) {
    const json = valueJson(value);
    if (json !== undefined) entries.push([key, json]);
  }
  return sortedObject(entries);
}

function valueJson(value: unknown): Json | undefined {
  if (value === undefined) return;
  if (value instanceof Uint8Array) return { $bytes: toBase64(value) };
  if (value instanceof Y.Map) return { $map: mapJson(value) };
  if (value instanceof Y.Array)
    return { $array: value.toArray().map((item) => valueJson(item) ?? null) };
  if (value instanceof Y.Text)
    return {
      $text: value
        .toDelta()
        .map(
          ({
            attributes,
            insert,
          }: {
            attributes?: Record<string, unknown>;
            insert: unknown;
          }) => {
            if (insert instanceof Y.AbstractType)
              throw new Error('a text embeds a Yjs type');
            return attributes && Object.keys(attributes).length
              ? { attributes: plainJson(attributes), insert: plainJson(insert) }
              : { insert: plainJson(insert) };
          }
        ),
    };
  if (value instanceof Y.AbstractType)
    throw new Error('the board holds a Yjs type a board has none of');
  return plainJson(value);
}

/** The board JSON of a board document. */
export function docToBoardJson(doc: Y.Doc): BoardJson {
  const entries: [string, Json][] = [];
  for (const [id, block] of doc.getMap<unknown>('blocks').entries()) {
    if (!(block instanceof Y.Map)) throw new Error(`block ${id} is not a map`);
    entries.push([id, mapJson(block)]);
  }
  return {
    blocks: sortedObject(entries) as Record<string, Record<string, Json>>,
  };
}

/** A board's saved document (a Yjs update) as board JSON. */
export function boardToJson(update: Uint8Array): BoardJson {
  const doc = new Y.Doc();
  try {
    Y.applyUpdate(doc, update);
    return docToBoardJson(doc);
  } finally {
    doc.destroy();
  }
}

/** The tag a value carries: an object of one key that is a tag. */
function tagOf(value: Json): [string, Json] | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    return null;
  const keys = Object.keys(value);
  return keys.length === 1 && TAGS.has(keys[0])
    ? [keys[0], value[keys[0]]]
    : null;
}

function plain(value: Json): unknown {
  const tagged = tagOf(value);
  if (tagged?.[0] === '$plain')
    return plainObject(objectOf(tagged[1], '$plain'));
  if (tagged) throw new Error('a plain value holds a tagged value');
  if (Array.isArray(value)) return value.map(plain);
  if (value !== null && typeof value === 'object') return plainObject(value);
  return value;
}

/** An object's entries as plain values, as it is. */
function plainObject(value: { [key: string]: Json }) {
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, plain(item)])
  );
}

function objectOf(value: Json, what: string) {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw new Error(`${what} is not an object`);
  return value;
}

/** A value as Yjs holds it, built prelim and set into its parent. */
function built(value: Json): unknown {
  const tagged = tagOf(value);
  if (!tagged || tagged[0] === '$plain') return plain(value);
  const [tag, inner] = tagged;
  switch (tag) {
    case '$map': {
      const map = new Y.Map<unknown>();
      fill(map, objectOf(inner, '$map'));
      return map;
    }
    case '$array': {
      if (!Array.isArray(inner)) throw new Error('$array is not a list');
      const array = new Y.Array<unknown>();
      const items = inner.map(built);
      // In parts: an array not yet in a document spreads what it is given
      // into one call's arguments, which a long list overflows.
      for (let at = 0; at < items.length; at += PUSH_PART)
        array.push(items.slice(at, at + PUSH_PART));
      return array;
    }
    case '$text': {
      if (!Array.isArray(inner)) throw new Error('$text is not a list of runs');
      const text = new Y.Text();
      text.applyDelta(
        inner.map((run) => {
          const { attributes, insert } = objectOf(run, 'a text run');
          return attributes === undefined
            ? { insert: plain(insert) }
            : { attributes: plain(attributes), insert: plain(insert) };
        })
      );
      return text;
    }
    default: {
      if (typeof inner !== 'string') throw new Error('$bytes is not a string');
      return fromBase64(inner);
    }
  }
}

function fill(map: Y.Map<unknown>, object: { [key: string]: Json }) {
  for (const key of Object.keys(object).sort(keyOrder))
    map.set(key, built(object[key]));
}

/** A board document built from its board JSON, under client 1 in key order:
 * one JSON is one document. */
export function boardJsonToDoc(board: BoardJson): Y.Doc {
  const doc = new Y.Doc();
  doc.clientID = BUILDER;
  const blocks = doc.getMap<unknown>('blocks');
  doc.transact(() => {
    for (const id of Object.keys(board.blocks).sort(keyOrder)) {
      const map = new Y.Map<unknown>();
      blocks.set(id, map);
      fill(map, objectOf(board.blocks[id], `block ${id}`));
    }
  });
  return doc;
}

/** A board JSON as the saved document (a Yjs update) the board opens from. */
export function boardFromJson(board: BoardJson): Uint8Array {
  const doc = boardJsonToDoc(board);
  try {
    return Y.encodeStateAsUpdate(doc);
  } finally {
    doc.destroy();
  }
}

/** A board JSON's size as the server counts it against the cap: its compact
 * UTF-8 bytes. */
export const boardJsonBytes = (board: BoardJson) =>
  new TextEncoder().encode(JSON.stringify(board)).byteLength;
