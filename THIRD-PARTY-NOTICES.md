# Third-party notices

This file records third-party software vendored into this repository, or
shipped by the site under a license that asks for notice, with its license.
Add an entry when another one is vendored.

---

## BlockSuite (vendored copy)

`vendor/blocksuite` holds BlockSuite's packages as plain files, from AFFiNE
(https://github.com/toeverything/AFFiNE), `canary`, commit
`5f1925499760f6954c1e656711d9fb6ed3168179`, directory `blocksuite/`. License: MIT,
`vendor/blocksuite/LICENSE`. Code it bundles keeps its own license file next to it:
`framework/global/src/gfx/perfect-freehand` and
`affine/blocks/surface/src/utils/{rough,points-on-path,points-on-curve,path-data-parser}`.
Capy's changes are listed in `vendor/blocksuite/README.md`.

---

## @toeverything/theme (Mozilla Public License 2.0)

BlockSuite's CSS variables, from npm at 1.1.23, unmodified
(https://github.com/toeverything/design). License: MPL-2.0, in the package's `LICENSE`;
its registry entry has no license field. It loads with the drawing board.

---

## PP-DocLayout_plus-L (model, added at image build)

`layout/Dockerfile` adds PaddlePaddle's ONNX export of PP-DocLayout_plus-L from
Hugging Face (`PaddlePaddle/PP-DocLayout_plus-L_onnx`, pinned revision and
SHA-256). The weights are not in this repository. The image's build changes
them: `layout/quantise.py` stores the convolutions' weights as int8, and the
service runs that copy.

License: Apache License, Version 2.0.

---

## RapidLaTeXOCR and its LaTeX-OCR weights (added at image build)

`formula/Dockerfile` installs the `rapid-latex-ocr` 0.0.9 wheel from PyPI
(https://github.com/RapidAI/RapidLaTeXOCR, pinned hash) and adds the project's
`v0.0.0` release files `encoder.onnx`, `decoder.onnx`, `image_resizer.onnx` and
`tokenizer.json` (pinned SHA-256), ONNX conversions of pix2tex's LaTeX-OCR
models (https://github.com/lukas-blecher/LaTeX-OCR). None of them are in this
repository. The image's build sets the package's default ONNX thread count to 1.

License: MIT for the RapidLaTeXOCR repository and for LaTeX-OCR; the wheel's
PyPI metadata says Apache-2.0.

---

## tungstenite (vendored copy)

`collaboration-rs/third_party/tungstenite` is the `tungstenite` 0.29.0 crate
from crates.io (upstream https://github.com/snapview/tungstenite-rs). Its
sources are byte-identical to the published package apart from the changes
below, each marked "Patched for Capy" in the code (Epo 2026-10-11 and
2026-10-12):

- `FrameCodec::write_out_buffer` (`src/protocol/frame/mod.rs`) gives back a
  write buffer grown past 64 KiB (`BUFFER_KEEP`) once it is written, so a
  socket does not keep a buffer the size of the largest message it was sent;
- `FrameCodec::read_frame` moves the bytes after a frame past 64 KiB to a
  fresh read buffer, so a socket does not keep (and reclaim) a buffer the
  size of the largest frame it received;
- `FrameCodec::out_buffer_capacity`, `FrameCodec::in_buffer_capacity`,
  `WebSocket::write_buffer_capacity` and `WebSocket::read_buffer_capacity`
  (`src/protocol/mod.rs`) read those buffers' capacity, for
  `collaboration-rs/crates/server/tests/socket_buffers.rs`.

Copyright (c) 2017 Alexey Galakhov; Copyright (c) 2016 Jason Housley.

License: MIT or Apache License, Version 2.0, at your option. The vendored
directory ships both texts (`LICENSE-MIT`, `LICENSE-APACHE`).

---

## HSK 3.0 word list (derived data)

`pipeline/pipeline/retrieval/hsk_words.tsv` (and its bench copy
`bench/rag/fixtures/hints-eval/hsk-levels.tsv`) lists the HSK 3.0 words with
their lowest level and their Traditional forms, taken from `complete.min.json`
of complete-hsk-vocabulary (https://github.com/drkameleon/complete-hsk-vocabulary).
Only the words, levels and Traditional forms are kept; the hints matcher uses
them to split Chinese messages into words (Epo 2026-10-20).

Copyright (c) 2026 Yanis Zafirópulos.

License: MIT. The full text is in each file's header.

---

## libheif-js, libheif and libde265 (HEIC/HEIF decoder)

The site loads `libheif-js` 1.23.5 from npm
(https://github.com/catdad-experiments/libheif-js) at runtime, only when an
HEIC or HEIF image is picked (`src/lib/decodeImage.ts`, Epo 2026-10-24, Q294,
Q333). Its `libheif-wasm/libheif-bundle.mjs` holds libheif
(https://github.com/strukturag/libheif) and its HEVC decoder libde265
(https://github.com/strukturag/libde265) compiled to WebAssembly, at the
versions its build script pins
(https://github.com/catdad-experiments/libheif-js/blob/v1.23.5/scripts/install.js).
The module ships unmodified as its own file, never bundled with Capy's code,
so a compatible build can replace it.

Copyright (c) struktur AG (libheif, libde265); Kiril Vatev (libheif-js).

License: GNU Lesser General Public License, version 3 (libheif-js, libheif and
libde265). The site serves this notice with the package's license texts at
`/licenses/libheif-js.txt` (`public/licenses/libheif-js.txt`); the LGPL is also
at https://www.gnu.org/licenses/lgpl-3.0.html.

---

## UTIF.js (utif2) and pako (TIFF decoder)

`utif2` 4.1.0 from npm (https://github.com/photopea/UTIF.js) decodes TIFF
sources in a chunk loaded only for one (`src/lib/decodeImage.ts`); it inflates
Deflate-compressed TIFFs with `pako` 1.0.11 (https://github.com/nodeca/pako).

Copyright (c) 2017 Photopea (UTIF.js); Copyright (C) 2014-2017 Vitaly Puzrin
and Andrei Tuputcyn (pako).

License: MIT (both). Each package ships the text (`LICENSE`).

---

## pdf.js image decoders and OpenJPEG (JPEG 2000 decoder)

JPEG 2000 sources are decoded by `pdfjs-dist` 4.8.69's
`image_decoders/pdf.image_decoders.mjs` (https://github.com/mozilla/pdf.js),
whose `JpxImage` runs OpenJPEG (https://github.com/uclouvain/openjpeg)
compiled to WebAssembly, in a chunk loaded only for one.

Copyright 2024 Mozilla Foundation (pdf.js); the OpenJPEG authors and
Université catholique de Louvain (OpenJPEG).

License: Apache License, Version 2.0 (pdf.js); BSD 2-Clause (OpenJPEG).

---

## Tabler Icons (copied glyphs)

`src/office-runtime/tablerGlyphs.ts` holds the path data of the outline glyphs
the Office editors draw, copied from `@tabler/icons` 3.50.0
(https://github.com/tabler/tabler-icons).

License: MIT, Copyright (c) 2020-2024 Paweł Kuna.

---

## ManimGX web player (vendored build)

`public/vendor/manimgx/0.1.1-capy.10/` holds ManimGX's player for the page,
built from Capy's fork https://github.com/samyung0/manimgx, branch
`capy/players` (on `capy/interactive`; ManimGX 0.1.1, https://github.com/academa-labs/manimgx,
with fixes to its GPU memory and the calls Capy's film controls need), at `387cca14dc746c452485103d954806327d0c7076` with
`scripts/manimgx-transparent.patch` then `scripts/manimgx-scale.patch` applied, the way its 0.1.1 Pyodide wheel builds it:
`_engine.web()` (`engine.js`, `engine.wasm`), without the fonts its own
controls are set in (Capy hides them). License: MIT, `LICENSE` there; the
crates compiled into it are listed with their licenses in `LICENSE-THIRD-PARTY`
(the Pyodide build carries no x264).

---

## Java coding exercises

The compiler worker loads the TeaVM runtime, compiler and class libraries
from [@live-codes/java-wasm 0.1.0](https://github.com/live-codes/java).
The package includes TeaVM and teavm-javac under Apache 2.0 and OpenJDK
components under GPLv2 with the Classpath Exception. The [distributed
notices and licenses](public/licenses/java-wasm.txt) include the upstream
source references.


---

## Shadcn Table

`src/components/ui/shadcn-table` adapts the Radix registry's table container,
horizontal overflow hook and column resize handle from
[anindosarker/shadcn-table](https://github.com/anindosarker/shadcn-table/tree/fd1a6dc9f33032523a4306973e3a44bafe3378f6/packages/shadcn-table/registry/radix).

```
MIT License

Copyright (c) 2026 Anindo Sarker
Copyright (c) 2022 Kevin Vandy

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
