// Writes collaboration-rs/crates/notes/fixtures/markdown/results.json.gz: the
// editor's agent markdown import (convertAgentMarkdown) over the corpus in
// src/features/notes/markdownParity.testing.ts and documents.json.gz beside
// the results, the answers the notes crate's Rust import is held to
// (crates/notes/tests/markdown.rs), and the shortcode table remark-emoji
// reads as crates/notes/src/markdown/emoji_names.rs. Run after a change to
// the import (Plate, remark, our rules) or new corpus entries:
//   pnpm --config.verify-deps-before-run=false run gen:markdown-parity
import { writeFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import {
  EMOJI_TABLE,
  emojiTable,
  parityCases,
  RESULTS,
} from '../src/features/notes/markdownParity.testing';

writeFileSync(EMOJI_TABLE, emojiTable());
writeFileSync(
  RESULTS,
  gzipSync(`${JSON.stringify(parityCases())}\n`, { level: 9 })
);
