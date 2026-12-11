// Writes collaboration-rs/crates/picture/fixtures/katex/results.json: what the
// board's KaTeX accepts and refuses in the formula corpus beside it, the
// answers katex-rs is held to (src/features/graph/katexParity.testing.ts).
// Run after a KaTeX upgrade, a change to its patch or new corpus entries:
//   pnpm --config.verify-deps-before-run=false run gen:katex-parity
import { writeFileSync } from 'node:fs';
import {
  katexResults,
  RESULTS,
} from '../src/features/graph/katexParity.testing';

writeFileSync(RESULTS, `${JSON.stringify(katexResults(), null, 2)}\n`);
