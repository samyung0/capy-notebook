// Writes collaboration-rs/crates/picture/fixtures/rows/results.jsonl: how the
// browser reads and draws each formula row of the corpus, the answers the
// picture renderer's port is held to (src/features/graph/rowParity.testing.ts).
// Run after a change to the row reader or the curve sampling:
//   pnpm --config.verify-deps-before-run=false run gen:row-parity
import { mkdirSync, writeFileSync } from 'node:fs';
import {
  RESULTS,
  resultsText,
  rowResults,
} from '../src/features/graph/rowParity.testing';

mkdirSync(new URL('.', RESULTS), { recursive: true });
writeFileSync(RESULTS, resultsText(rowResults()));
