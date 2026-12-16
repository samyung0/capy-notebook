import { generateNKeysBetween } from '@blocksuite/affine/std/gfx';
import { nanoid } from '@blocksuite/affine/store';
import * as Y from 'yjs';
import { DRAWING_BOARD_MAX } from '@/api/limits.generated';
import { m } from '@/i18n';
import { CopyError } from '@/lib/copyError';
import { AREA_PROP, areaBox, type Box, unite } from './boardGeometry';
import { boardJsonBytes, docToBoardJson } from './boardJson';
import { checkSavedBoard } from './boardLoad';
import { holds } from './boardRules';
import {
  boardItems,
  COUNTED_KINDS,
  findings,
  PICTURE_KINDS,
  pictureAddRefusal,
  picturesRefusal,
} from './serverDrawn';

type RecordMap = Y.Map<unknown>;
const children = (map: RecordMap) => map.get('sys:children') as Y.Array<string>;

function parts(doc: Y.Doc) {
  const blocks = doc.getMap<RecordMap>('blocks');
  const all = [...blocks.values()];
  const root = (kind: string) => {
    const found = all.find((block) => block.get('sys:flavour') === kind);
    if (!found) throw new CopyError(m.canvas_copy_failed());
    return found;
  };
  const page = root('affine:page');
  const surface = root('affine:surface');
  const elements = (surface.get('prop:elements') as RecordMap).get(
    'value'
  ) as Y.Map<RecordMap>;
  return { blocks, elements, page, surface };
}

const unsupported = (block: RecordMap) => {
  switch (block.get('sys:flavour')) {
    case 'affine:embed-capy-material':
      switch (block.get('prop:kind')) {
        case 'quiz':
          return m.drawing_board_quiz();
        case 'flashcards':
          return m.drawing_board_flashcards();
        case 'film':
          return m.drawing_board_film();
        default:
          return m.canvas_copy_unsupported();
      }
    case 'affine:embed-capy-link':
      return m.drawing_board_link();
    case 'affine:embed-capy-picture':
      return m.canvas_copy_stickers();
    default:
      return m.canvas_copy_unsupported();
  }
};

type End = { id?: string; position?: number[] };
const ends = (map: RecordMap) =>
  ['source', 'target'].map((key) => ({ end: map.get(key) as End, key }));

/** Anything removed here is named before the teacher accepts the copy. Only
 * this detached document is changed. The page, area and locks of the receiving
 * board are never taken from a workspace. */
export async function prepareCanvasCopy(
  update: Uint8Array,
  options: {
    sample: boolean;
    pictures: number;
    assets: readonly string[];
    formulas: (value: unknown) => readonly string[];
  }
) {
  const checked = checkSavedBoard(update, 'workspace');
  if (checked.misfits.length) throw new CopyError(m.canvas_copy_failed());
  const doc = new Y.Doc();
  try {
    Y.applyUpdate(doc, update);
    const { blocks, elements, page, surface } = parts(doc);
    const targets = holds('question');
    const omitted = new Map<string, number>();
    const warn = (message: string) =>
      omitted.set(message, (omitted.get(message) ?? 0) + 1);
    const roots = [
      ...children(page).toArray(),
      ...children(surface).toArray(),
    ].filter((id) => blocks.get(id) !== surface);
    const top = new Set(roots);
    if ([...elements.keys()].some((id) => blocks.has(id)))
      throw new CopyError(m.canvas_copy_failed());
    for (const id of roots) {
      const block = blocks.get(id) as RecordMap;
      const kind = block.get('sys:flavour');
      if (kind === 'affine:note' && block.get('prop:displayMode') === 'doc') {
        warn(m.canvas_copy_hidden_note());
        top.delete(id);
      } else if (!targets.parents.has(String(kind))) {
        warn(unsupported(block));
        top.delete(id);
      }
    }
    for (const [id, element] of elements) {
      const kind = String(element.get('type'));
      if (targets.elements.has(kind)) continue;
      if (kind === 'mindmap') {
        for (const node of (element.get('children') as RecordMap).keys())
          elements.delete(node);
        warn(m.drawing_board_mind_map());
      } else warn(m.canvas_copy_unsupported());
      elements.delete(id);
    }
    const items = boardItems(
      {
        blocks: [...top].map((id) => ({ id })),
        elements: [...elements].map(([id, yMap]) => ({ id, yMap })),
      },
      doc.getMap<unknown>('blocks'),
      options.formulas
    );
    for await (const { id, message } of findings(items, 'workspace')) {
      if (top.delete(id) || elements.has(id)) warn(message);
      elements.delete(id);
    }
    // A removed picture inside a note leaves the note itself intact.
    const assets = new Set(options.assets);
    const images = new Map<string, string>();
    let held = options.pictures;
    const byIndex = (a: string, b: string) => {
      const left = String(blocks.get(a)?.get('prop:index'));
      const right = String(blocks.get(b)?.get('prop:index'));
      return left < right ? -1 : left > right ? 1 : 0;
    };
    const descendants = new Set<string>();
    const visit = (id: string): boolean => {
      const map = blocks.get(id) as RecordMap;
      if (PICTURE_KINDS.includes(String(map.get('sys:flavour')))) {
        const asset = String(map.get('prop:sourceId'));
        const refusal = pictureAddRefusal(held, {
          canvas: !options.sample,
          sample: options.sample,
        });
        if (refusal || !assets.has(asset)) {
          warn(refusal ?? m.canvas_copy_missing_image());
          return false;
        }
        held++;
        if (!images.has(asset)) images.set(asset, nanoid());
      }
      descendants.add(id);
      const list = children(map);
      let at = 0;
      for (const child of list.toArray()) {
        if (visit(child)) at++;
        else list.delete(at, 1);
      }
      return true;
    };
    for (const id of [...top].sort(byIndex)) if (!visit(id)) top.delete(id);

    // Do not let a dangling connection bind to an unrelated destination
    // object. Remove empty groups too, including groups of removed groups.
    const has = (id: string) => top.has(id) || elements.has(id);
    let removed = true;
    while (removed) {
      removed = false;
      for (const [id, map] of elements) {
        const kind = map.get('type');
        if (kind === 'group') {
          const group = map.get('children') as RecordMap;
          for (const child of group.keys())
            if (!has(child)) group.delete(child);
          if (group.size) continue;
        } else if (
          kind !== 'connector' ||
          !ends(map).some(({ end }) => end.id && !has(end.id))
        )
          continue;
        warn(m.canvas_copy_unlinked());
        elements.delete(id);
        removed = true;
      }
    }
    const records = [
      ...[...top].map((id) => ({
        id,
        map: blocks.get(id) as RecordMap,
        prefix: 'prop:',
      })),
      ...[...elements].map(([id, map]) => ({ id, map, prefix: '' })),
    ];
    const boxes: Box[] = [];
    const ordered = records
      .map(({ id, map, prefix }) => {
        map.delete(prefix + 'lockedBySelf');
        const xywh = map.get(prefix + 'xywh');
        if (typeof xywh === 'string') {
          const [x, y, w, h] = JSON.parse(xywh) as number[];
          boxes.push({ h, w, x, y });
        } else if (map.get('type') === 'connector') {
          for (const { end } of ends(map))
            if (!end.id && end.position)
              boxes.push({
                h: 0,
                w: 0,
                x: end.position[0],
                y: end.position[1],
              });
        }
        return { id, index: String(map.get(prefix + 'index')) };
      })
      .sort((a, b) => (a.index < b.index ? -1 : a.index > b.index ? 1 : 0));
    const bounds = boxes.length ? unite(boxes) : null;
    const copies = new Map(
      [...descendants, ...elements.keys()].map((id) => [id, nanoid()])
    );
    const newId = (old: string) => {
      const id = copies.get(old);
      if (!id) throw new CopyError(m.canvas_copy_failed());
      return id;
    };
    // Each paste rewrites references as a unit. No clipboard access, no
    // replacement of the existing question background, no inherited locks.
    const paste = (dest: Y.Doc, firstIndex: string) => {
      if (!bounds) throw new CopyError(m.canvas_copy_empty());
      const into = parts(dest);
      const area = areaBox(into.page.get(AREA_PROP));
      const dx = area.x + (area.w - bounds.w) / 2 - bounds.x;
      const dy = area.y + (area.h - bounds.h) / 2 - bounds.y;
      const indices = generateNKeysBetween(firstIndex, null, ordered.length);
      const indexOf = new Map(ordered.map(({ id }, i) => [id, indices[i]]));
      const move = (
        map: RecordMap,
        copy: RecordMap,
        id: string,
        prefix: string
      ) => {
        copy.set(prefix + 'index', indexOf.get(id));
        const key = prefix + 'xywh';
        const xywh = map.get(key);
        if (typeof xywh === 'string') {
          const [x, y, w, h] = JSON.parse(xywh) as number[];
          copy.set(key, JSON.stringify([x + dx, y + dy, w, h]));
        }
      };
      for (const id of descendants) {
        const block = blocks.get(id) as RecordMap;
        const copy = block.clone();
        // Only the approved view may travel to a question or answer.
        copy.delete('prop:model3d');
        copy.set('sys:id', newId(id));
        copy.set(
          'sys:children',
          Y.Array.from(children(block).toArray().map(newId))
        );
        if (top.has(id)) move(block, copy, id, 'prop:');
        const asset = block.get('prop:sourceId');
        if (typeof asset === 'string')
          copy.set('prop:sourceId', images.get(asset));
        into.blocks.set(newId(id), copy);
      }
      for (const [from, to] of [
        [page, into.page],
        [surface, into.surface],
      ]) {
        children(to).push(
          children(from)
            .toArray()
            .filter((id) => top.has(id))
            .map(newId)
        );
      }
      for (const [id, map] of elements) {
        const copy = map.clone();
        copy.set('id', newId(id));
        move(map, copy, id, '');
        if (map.get('type') === 'group') {
          copy.set(
            'children',
            new Y.Map(
              [...(map.get('children') as RecordMap)].map(([child, value]) => [
                newId(child),
                value,
              ])
            )
          );
        }
        if (map.get('type') === 'connector') {
          for (const { key, end } of ends(map)) {
            if (end.id) copy.set(key, { ...end, id: newId(end.id) });
            else if (end.position)
              copy.set(key, {
                ...end,
                position: [end.position[0] + dx, end.position[1] + dy],
              });
          }
        }
        into.elements.set(newId(id), copy);
      }
    };
    return {
      count: bounds ? records.length : 0,
      images,
      omitted,
      /** Build against a throw-away copy before touching the editor. A
       * refusal leaves even the undo stack and image store unchanged. */
      trial(dest: Y.Doc, firstIndex: string) {
        const trial = new Y.Doc();
        try {
          const vector = Y.encodeStateVector(dest);
          Y.applyUpdate(trial, Y.encodeStateAsUpdate(dest));
          trial.transact(() => paste(trial, firstIndex));
          if (boardJsonBytes(docToBoardJson(trial)) > DRAWING_BOARD_MAX)
            throw new CopyError(m.drawing_answer_too_big());
          const combined = checkSavedBoard(
            Y.encodeStateAsUpdate(trial),
            'question'
          );
          // Picture slots can fill while the teacher confirms or files load.
          const refusal = picturesRefusal(
            Object.values(combined.blocks).filter((block) =>
              COUNTED_KINDS.includes(String(block['sys:flavour']))
            ).length
          );
          if (refusal) throw new CopyError(refusal);
          return Y.encodeStateAsUpdate(trial, vector);
        } finally {
          trial.destroy();
        }
      },
    };
  } finally {
    doc.destroy();
  }
}

export type CanvasCopy = Awaited<ReturnType<typeof prepareCanvasCopy>>;
