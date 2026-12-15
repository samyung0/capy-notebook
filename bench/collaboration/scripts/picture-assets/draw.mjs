// Run from the repository root with a release build, server fonts and ImageMagick.
// Sends files directly to the child to explore counts beyond admission.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import * as Y from "yjs";

const binaries = process.argv.slice(2);
if (!binaries.length)
  binaries.push("collaboration-rs/target/release/capy-collaboration");
const first = readFileSync(
  "collaboration-rs/crates/server/fixtures/board-first-state.bin",
);
function length(n) {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32LE(n);
  return bytes;
}

function request(count, image) {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, first);
  const blocks = doc.getMap("blocks");
  const files = [length(count)];
  for (let i = 0; i < count; i++) {
    const id = "p" + i;
    const block = new Y.Map();
    blocks.set(id, block);
    block.set("sys:id", id);
    block.set("sys:flavour", "affine:image");
    block.set("sys:version", 1);
    block.set("sys:children", new Y.Array());
    block.set("prop:sourceId", id);
    block.set("prop:index", "b" + String(i).padStart(3, "0"));
    block.set(
      "prop:xywh",
      JSON.stringify([(i % 5) * 380, Math.floor(i / 5) * 280, 360, 260]),
    );
    blocks.get("surface").get("sys:children").push([id]);
    files.push(length(id.length), Buffer.from(id), length(image.length), image);
  }
  const board = Y.encodeStateAsUpdate(doc);
  return Buffer.concat([length(board.length), board, ...files]);
}

for (const [size, format] of [
  [600, "jpg"],
  [2400, "jpg"],
  [2400, "png64"],
]) {
  const image = execFileSync(
    "magick",
    [
      "-size",
      size + "x" + size,
      "gradient:navy-white",
      "-quality",
      "85",
      format + ":",
    ],
    { maxBuffer: 2 << 20 },
  );
  if (image.length > 1 << 20) throw Error("fixture over 1 MiB");
  for (const count of [1, 10, 16, 20]) {
    const input = request(count, image);
    let reference;
    for (const binary of binaries) {
      const result = spawnSync(
        "/usr/bin/time",
        [process.platform === "darwin" ? "-l" : "-v", binary, "picture"],
        {
          input,
          timeout: 20000,
          maxBuffer: 2 << 20,
          env: {
            CAPY_PICTURE_FONTS: "collaboration-rs/crates/picture/fonts/server",
            CAPY_PICTURE_MEMORY_LIMIT: String(100 << 20),
          },
        },
      );
      if (result.status !== 0 || result.stdout?.[0] !== 80)
        throw Error(
          result.stderr + " " + result.stdout?.toString().slice(0, 120),
        );
      const sha256 = createHash("sha256").update(result.stdout).digest("hex");
      if (reference && reference !== sha256)
        throw Error("Draw outputs disagree");
      reference = sha256;
      console.log(
        JSON.stringify({
          binary,
          size,
          format,
          count,
          fileBytes: image.length,
          sha256,
          time: result.stderr
            .toString()
            .trim()
            .split("\n")
            .slice(0, process.platform === "darwin" ? 2 : 10),
        }),
      );
    }
  }
}
