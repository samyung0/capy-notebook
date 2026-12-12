// Run from the repository root with the release collaboration binary built.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import * as Y from "yjs";

const binary =
  process.argv[2] ?? "collaboration-rs/target/release/capy-collaboration";
const first = readFileSync(
  "collaboration-rs/crates/server/fixtures/board-first-state.bin",
);
for (const [width, scale] of [
  [400, 1],
  [400, 0.1],
  [40, 0.1],
  [0, 1],
]) {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, first);
  const blocks = doc.getMap("blocks");
  function add(parent, id, flavour, props) {
    const block = new Y.Map();
    blocks.set(id, block);
    block.set("sys:id", id);
    block.set("sys:flavour", flavour);
    block.set("sys:version", 1);
    block.set("sys:children", new Y.Array());
    for (const [key, value] of Object.entries(props))
      block.set("prop:" + key, value);
    blocks.get(parent).get("sys:children").push([id]);
  }
  doc.transact(() => {
    add("page", "n", "affine:note", {
      xywh: JSON.stringify([0, 100, width, 100]),
      index: "a5",
      displayMode: "edgeless",
      edgeless: new Y.Map([
        ["scale", scale],
        [
          "style",
          new Y.Map([
            ["borderRadius", 8],
            ["borderSize", 4],
            ["borderStyle", "none"],
            ["shadowType", ""],
          ]),
        ],
      ]),
    });
    for (let i = 0; i < 100; i++)
      add("n", "p" + i, "affine:paragraph", {
        type: "text",
        text: new Y.Text("word ".repeat(800)),
      });
  });
  const bytes = Y.encodeStateAsUpdate(doc);
  const input = Buffer.alloc(bytes.length + 8);
  input.writeUInt32LE(bytes.length);
  input.set(bytes, 4);
  const start = performance.now();
  const result = spawnSync(binary, ["picture"], {
    input,
    timeout: 20000,
    maxBuffer: 2 << 20,
    env: {
      CAPY_PICTURE_FONTS: "collaboration-rs/crates/picture/fonts/server",
      CAPY_PICTURE_MEMORY_LIMIT: String(100 << 20),
    },
  });
  const ms = Math.round(performance.now() - start);
  if (result.status !== 0 || result.stdout?.[0] !== 80) {
    console.error({
      width,
      scale,
      ms,
      error: result.error?.message,
      stderr: result.stderr?.toString().slice(-160),
      response: result.stdout?.toString().slice(0, 140),
    });
    process.exitCode = 1;
    continue;
  }
  console.log(
    JSON.stringify({
      binary,
      width,
      scale,
      ms,
      bytes: result.stdout.length,
      sha256: createHash("sha256").update(result.stdout).digest("hex"),
    }),
  );
}
