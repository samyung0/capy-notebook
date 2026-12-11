// Liberation Sans, Serif and Mono as plain TTF files for the picture renderer
// (plan §4): Arial's, Times New Roman's and the note code stack's stand-ins.
// BetterOffice ships them zstd-packed (`woff2t+zstd`, a variant packed against
// its Regular face); its own decoder (`fontpack.wasm`) unpacks them here once,
// and each file is checked against the pack manifest's SHA-256.
//
//   node collaboration-rs/crates/picture/scripts/liberation.mjs

import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const crate = join(dirname(fileURLToPath(import.meta.url)), '..');
const packages = join(crate, '../../../vendor/betteroffice/packages');
const assets = join(packages, 'fonts-latin/assets');
const out = join(crate, 'fonts');
const manifest = JSON.parse(
  readFileSync(join(assets, 'manifest.json'), 'utf8')
);

const { instance } = await WebAssembly.instantiate(
  readFileSync(join(packages, 'fonts/dist/decoder/fontpack.wasm')),
  {}
);
const wasm = instance.exports;
const MAX_OUTPUT = 64 * 1024 * 1024;

function put(bytes) {
  const ptr = wasm.fp_alloc(bytes.length) >>> 0;
  new Uint8Array(wasm.memory.buffer, ptr, bytes.length).set(bytes);
  return ptr;
}

/** A packed face's TTF and its unpacked payload (the dictionary its variants
 * are packed against). */
function decode(bytes, dict) {
  const src = put(bytes);
  const dictPtr = dict ? put(dict) : 0;
  const code = wasm.fp_decode_face(
    src,
    bytes.length,
    dictPtr,
    dict?.length ?? 0,
    MAX_OUTPUT,
    1
  );
  if (code !== 0) throw new Error(`fontpack decode failed: ${code}`);
  const read = (ptr, len) =>
    new Uint8Array(wasm.memory.buffer, ptr() >>> 0, len() >>> 0).slice();
  const font = read(wasm.fp_out_ptr, wasm.fp_out_len);
  const payload = read(wasm.fp_payload_ptr, wasm.fp_payload_len);
  wasm.fp_out_free();
  wasm.fp_payload_free();
  if (dictPtr) wasm.fp_free(dictPtr, dict.length);
  wasm.fp_free(src, bytes.length);
  return { font, payload };
}

mkdirSync(out, { recursive: true });
const faces = manifest.faces.filter(({ family }) =>
  family.startsWith('Liberation')
);
const payloads = new Map();
// Regular faces first: the others are packed against them.
faces.sort((a, b) => Number(a.dict !== null) - Number(b.dict !== null));
for (const face of faces) {
  const dict = face.dict ? payloads.get(face.dict) : undefined;
  if (face.dict && !dict)
    throw new Error(`${face.file}: ${face.dict} not unpacked`);
  const { font, payload } = decode(readFileSync(join(assets, face.file)), dict);
  const sha = createHash('sha256').update(font).digest('hex');
  if (sha !== face.sha256)
    throw new Error(`${face.source}: SHA-256 ${sha}, manifest ${face.sha256}`);
  payloads.set(face.file, payload);
  writeFileSync(join(out, face.source), font);
  process.stdout.write(`${face.source} (${font.length} bytes)\n`);
}
mkdirSync(join(out, 'LICENSES'), { recursive: true });
copyFileSync(
  join(packages, 'fonts-latin/LICENSES/OFL-Liberation.txt'),
  join(out, 'LICENSES/OFL-Liberation.txt')
);
