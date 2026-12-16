// Run with tsx after draw.mjs has written the wire fixtures.
// One locked picture note, a separate answer and 9 or 15 surface images.
import { readFileSync, writeFileSync } from 'node:fs';
import * as Y from 'yjs';
import { docToBoardJson } from '../../../../src/features/blocksuite/boardJson.ts';

const [source, kit] = process.argv.slice(2);
for (const n of [10, 16]) {
  const input = readFileSync(source + '/textured-' + n + '.bin');
  let offset = 0;
  function next() {
    const size = input.readUInt32LE(offset);
    offset += 4;
    const data = input.subarray(offset, offset + size);
    offset += size;
    return data;
  }
  const doc = new Y.Doc();
  Y.applyUpdate(doc, next());
  if (input.readUInt32LE(offset) !== n) throw Error('picture count');
  offset += 4;
  if (next().toString() !== 'p0') throw Error('picture id');
  const png = next();
  if (png.length > 1 << 20 || png.length * n > 10 << 20) throw Error('bytes');
  const blocks = doc.getMap('blocks');
  blocks.get('q').set('prop:xywh', '[12,12,940,100]');
  const text = blocks.get('q0').get('prop:text');
  text.delete(0, text.length);
  text.insert(0, '求全程的平均速度，並寫出計算步驟。简体汉语学习😀');
  text.insert(text.length, '第三題 简体汉语学习', { bold: true });
  writeFileSync(kit + '/' + n + '.json', JSON.stringify(docToBoardJson(doc)));
  writeFileSync(kit + '/' + n + '.bin', Y.encodeStateAsUpdate(doc));
  writeFileSync(kit + '/' + n + '.png', png);
}
