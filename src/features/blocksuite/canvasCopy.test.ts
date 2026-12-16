import { expect, it } from 'vitest';
import * as Y from 'yjs';
import { m } from '@/i18n';
import { fromBase64 } from './base64';
import {
  SAVED,
  withCanvasBlock,
  withElements,
  withPageProps,
} from './boardFixture';
import { checkSavedBoard } from './boardLoad';
import { prepareCanvasCopy } from './canvasCopy';
import { PICTURES_MAX, tooManyPictures } from './picturesMax';

const options = {
  assets: ['photo'],
  formulas: () => [],
  pictures: 0,
  sample: false,
};
const dest = () => {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, withPageProps(fromBase64(SAVED), { area: [100, 80] }));
  return doc;
};
const read = (doc: Y.Doc) =>
  checkSavedBoard(Y.encodeStateAsUpdate(doc), 'question');

it.each(['quiz', 'flashcards', 'film'])(
  'names a skipped %s and copies editable content without replacing the destination',
  async (kind) => {
    const source = withCanvasBlock('affine:embed-capy-material', {
      kind,
      materialId: 'asset',
      title: 'Lesson',
    });
    const plan = await prepareCanvasCopy(source, options);
    expect([...plan.omitted.values()]).toEqual([1]);
    const doc = dest();
    const update = plan.trial(doc, 'a1');
    expect(Object.keys(read(doc).elements)).toHaveLength(1);
    Y.applyUpdate(doc, update);
    const { elements, blocks } = read(doc);
    expect(Object.keys(elements)).toHaveLength(2);
    expect(Object.values(elements).map((e) => e.xywh)).toContain(
      '[650,420,820,520]'
    );
    expect(Object.keys(blocks)).toHaveLength(2);
    expect(checkSavedBoard(source, 'workspace').blocks.extra['prop:kind']).toBe(
      kind
    );
    doc.destroy();
  }
);

it('uses Done refusals and removes mind maps with their nodes and orphaned connections', async () => {
  const source = withElements(
    { id: 'topic', shapeType: 'rect', type: 'shape', xywh: '[0,0,120,40]' },
    {
      children: new Y.Map([['topic', { index: 'a0' }]]),
      id: 'map',
      layoutType: 0,
      style: 1,
      type: 'mindmap',
    },
    { latex: 'ש', type: 'formula', xywh: '[1,1,100,60]' },
    { latex: '\\def\\a{x}\\a', type: 'formula', xywh: '[1,1,100,60]' },
    {
      mode: 2,
      source: { id: 'topic' },
      target: { position: [35, 50] },
      type: 'connector',
    }
  );
  const copy = await prepareCanvasCopy(source, options);
  expect(copy.count).toBe(1);
  expect([...copy.omitted.keys()]).toEqual([
    m.drawing_board_mind_map(),
    m.drawing_board_character_refused({ char: 'ש' }),
    m.drawing_board_formula_defines({ command: '\\def' }),
    m.canvas_copy_unlinked(),
  ]);
});

it('remaps links to fresh, unlocked ids on a copy that collides with existing ids', async () => {
  const source = withElements(
    {
      id: 'box',
      lockedBySelf: true,
      shapeType: 'rect',
      type: 'shape',
      xywh: '[0,0,120,40]',
    },
    {
      mode: 2,
      source: { id: 'box' },
      target: { position: [40, 60] },
      type: 'connector',
    },
    {
      children: new Y.Map([
        ['box', true],
        ['KcbWPydu9W', true],
      ]),
      title: new Y.Text(),
      type: 'group',
    }
  );
  const copy = await prepareCanvasCopy(source, options);
  const doc = dest();
  Y.applyUpdate(doc, copy.trial(doc, 'a1'));
  const records = Object.values(read(doc).elements);
  const shape = records.find((item) => item.type === 'shape');
  expect(shape?.id).not.toBe('box');
  expect(shape?.lockedBySelf).toBeUndefined();
  expect(records.find((item) => item.type === 'connector')?.source).toEqual({
    id: shape?.id,
  });
  expect(
    Object.keys(
      records.find((item) => item.type === 'group')?.children as object
    )
  ).toContain(shape?.id);
  doc.destroy();
});

it('counts blocks, copies only source-owned images under fresh ids and omits new images on samples', async () => {
  const source = withCanvasBlock('affine:image', {
    model3d: 'coordinates',
    sourceId: 'photo',
  });
  const copy = await prepareCanvasCopy(source, options);
  const doc = dest();
  Y.applyUpdate(doc, copy.trial(doc, 'a1'));
  expect(Object.values(read(doc).blocks).some((b) => 'prop:model3d' in b)).toBe(
    false
  );
  const id = copy.images.get('photo');
  expect(id).toBeTruthy();
  expect(id).not.toBe('photo');
  expect(
    Object.values(read(doc).blocks).find(
      (block) => block['sys:flavour'] === 'affine:image'
    )?.['prop:sourceId']
  ).toBe(id);
  for (const override of [
    { sample: true },
    { pictures: PICTURES_MAX },
    { assets: [] },
  ]) {
    const filtered = await prepareCanvasCopy(source, {
      ...options,
      ...override,
    });
    expect(filtered.omitted.size).toBe(1);
    expect(filtered.images.size).toBe(0);
    expect(filtered.count).toBe(1);
  }
  doc.destroy();
});

it('reserves the remaining picture slots in drawing order and remaps a repeated file just once', async () => {
  const source = withCanvasBlock('affine:image', {
    index: 'a2',
    sourceId: 'photo',
  });
  const canvas = new Y.Doc();
  Y.applyUpdate(canvas, source);
  const blocks = canvas.getMap<Y.Map<unknown>>('blocks');
  const surface = [...blocks.values()].find(
    (b) => b.get('sys:flavour') === 'affine:surface'
  );
  if (!surface) throw new Error('no canvas');
  for (const [id, index, asset] of [
    ['first', 'a0', 'photo'],
    ['last', 'a3', 'other'],
  ]) {
    const image = blocks.get('extra')?.clone();
    if (!image) throw new Error('no picture');
    image.set('sys:id', id);
    image.set('prop:index', index);
    image.set('prop:sourceId', asset);
    blocks.set(id, image);
    (surface.get('sys:children') as Y.Array<string>).push([id]);
  }
  const copy = await prepareCanvasCopy(Y.encodeStateAsUpdate(canvas), {
    ...options,
    assets: ['photo', 'other'],
    pictures: PICTURES_MAX - 2,
  });
  expect([...copy.images.keys()]).toEqual(['photo']);
  expect([...copy.omitted.values()]).toEqual([1]);
  const doc = dest();
  Y.applyUpdate(doc, copy.trial(doc, 'a1'));
  const pictures = Object.values(read(doc).blocks).flatMap((block) =>
    block['prop:sourceId'] ? [block['prop:sourceId']] : []
  );
  expect(pictures).toEqual([
    copy.images.get('photo'),
    copy.images.get('photo'),
  ]);
  doc.destroy();
  canvas.destroy();
});

it('warns about a document-only note and centres only visible objects without fetching its picture', async () => {
  const source = new Y.Doc();
  Y.applyUpdate(source, withCanvasBlock('affine:image', { sourceId: 'photo' }));
  const blocks = source.getMap<Y.Map<unknown>>('blocks');
  for (const block of blocks.values()) {
    const children = block.get('sys:children') as Y.Array<string>;
    if (block.get('sys:flavour') === 'affine:page') children.push(['hidden']);
    if (block.get('sys:flavour') === 'affine:surface') children.delete(0, 1);
  }
  blocks.set(
    'hidden',
    new Y.Map<unknown>([
      ['sys:id', 'hidden'],
      ['sys:flavour', 'affine:note'],
      ['sys:children', Y.Array.from(['extra'])],
      ['prop:index', 'a1'],
      ['prop:xywh', '[6000,4000,180,120]'],
      ['prop:displayMode', 'doc'],
    ])
  );
  const copy = await prepareCanvasCopy(Y.encodeStateAsUpdate(source), options);
  expect(copy.omitted.get(m.canvas_copy_hidden_note())).toBe(1);
  expect(copy.images.size).toBe(0);
  const doc = dest();
  Y.applyUpdate(doc, copy.trial(doc, 'a1'));
  const result = read(doc);
  expect(Object.keys(result.blocks)).toHaveLength(2);
  expect(Object.values(result.elements).map((el) => el.xywh)).toContain(
    '[650,420,820,520]'
  );
  source.destroy();
  doc.destroy();
});

it('rechecks picture capacity if the drawing filled up after preparation', async () => {
  const source = withCanvasBlock('affine:image', { sourceId: 'photo' });
  const waiting = await prepareCanvasCopy(source, options);
  const doc = dest();
  for (let i = 0; i < PICTURES_MAX; i++) {
    const copy = await prepareCanvasCopy(source, { ...options, pictures: i });
    Y.applyUpdate(doc, copy.trial(doc, 'a1'));
  }
  const before = Y.encodeStateAsUpdate(doc);
  expect(() => waiting.trial(doc, 'a1')).toThrow(tooManyPictures());
  expect(Y.encodeStateAsUpdate(doc)).toEqual(before);
  doc.destroy();
});
