// Run from the repository root with a release build, server fonts and ImageMagick.
// Sends files directly to the child to explore counts beyond admission.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import * as Y from "yjs";

const inputs = process.env.CAPY_PICTURE_INPUT_DIR;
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

function block(blocks, id, parent, kind, props) {
  const node = new Y.Map();
  blocks.set(id, node);
  node.set("sys:id", id);
  node.set("sys:flavour", "affine:" + kind);
  node.set("sys:version", 1);
  node.set("sys:children", new Y.Array());
  for (const [key, value] of Object.entries(props))
    node.set("prop:" + key, value);
  blocks.get(parent).get("sys:children").push([id]);
}
// Same locked question note as picture_child.rs, near the whole-copy
// threshold. Its picture counts as one placement, replacing p0 on the surface.
function question(blocks, width) {
  function note(id, xywh, lockedBySelf) {
    const style = new Y.Map(
      Object.entries({
        borderRadius: 8,
        borderSize: 4,
        borderStyle: "none",
        shadowType: "",
      }),
    );
    block(blocks, id, "page", "note", {
      index: lockedBySelf ? "a1" : "a2",
      xywh,
      lockedBySelf,
      displayMode: "edgeless",
      edgeless: new Y.Map([["style", style]]),
    });
  }
  note("q", JSON.stringify([0, 0, width, 100]), true);
  block(blocks, "qi", "q", "image", { sourceId: "p0" });
  for (let i = 0; i < 3; i++)
    block(blocks, "q" + i, "q", "paragraph", {
      type: "text",
      text: new Y.Text("A part of the question that wraps over a line or two."),
    });
  note("a", "[1350,600,500,100]", false);
  block(blocks, "a0", "a", "paragraph", {
    type: "text",
    text: new Y.Text("The answer, written beside the drawing."),
  });
}

function request(count, image, noteWidth = 0, rotation = 0) {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, first);
  const blocks = doc.getMap("blocks");
  const files = [length(count)];
  for (let i = 0; i < count; i++) {
    const id = "p" + i;
    files.push(length(id.length), Buffer.from(id), length(image.length), image);
    if (noteWidth && i === 0) {
      question(blocks, noteWidth);
      if (rotation) blocks.get("q").set("prop:rotate", rotation);
      continue;
    }
    block(blocks, id, "surface", "image", {
      sourceId: id,
      index: "b" + String(i).padStart(3, "0"),
      xywh: JSON.stringify([(i % 5) * 380, Math.floor(i / 5) * 280, 360, 260]),
    });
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
  if (inputs && format === "png64") {
    // Nearly 10 MiB of compressed files in each draw. Keep the largest
    // decoded size and give the gradient some texture, as picture_child does.
    for (const [count, rows] of [
      [10, 78],
      [16, 46],
    ]) {
      const textured = execFileSync(
        "magick",
        [
          "-size",
          "2400x2400",
          "gradient:navy-white",
          "-seed",
          "45",
          "-region",
          "2400x" + rows + "+0+0",
          "+noise",
          "Uniform",
          "+region",
          "-quality",
          "85",
          "png64:",
        ],
        { maxBuffer: 2 << 20 },
      );
      if (textured.length > 1 << 20 || textured.length * count > 10 << 20)
        throw Error("adjust noise for this ImageMagick build");
      if (count === 10) {
        // Either side of the picture-note band threshold (960: a 1,920 by
        // 2,182 copy, whole; 980: 1,960 by 2,222, in bands) and two turns.
        for (const [width, degrees] of [
          [960, 0],
          [980, 0],
          [1300, 17],
          [1300, 90],
        ]) {
          writeFileSync(
            inputs + "/extra-" + width + "-" + degrees + ".bin",
            request(count, textured, width, degrees),
          );
        }
        // Vary only one of note size, input bytes or placement count.
        for (const [n, width] of [
          [8, 1300],
          [9, 1300],
          [10, 1150],
          [10, 1450],
        ]) {
          writeFileSync(
            inputs + "/control-" + n + "-" + width + ".bin",
            request(n, textured, width),
          );
        }
      }
      writeFileSync(
        inputs + "/textured-" + count + ".bin",
        request(count, textured, 1300),
      );
    }
  }
  for (const count of [1, 10, 16, 20]) {
    const input = request(count, image);
    if (inputs) {
      const base = inputs + "/" + size + "-" + format + "-" + count;
      writeFileSync(base + ".bin", input);
      if (size === 2400 && (count === 10 || count === 16))
        writeFileSync(base + "-mixed.bin", request(count, image, 1300));
      continue;
    }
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
