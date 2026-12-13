import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  EMOJI_TABLE,
  emojiTable,
  parityCases,
  storedCases,
} from './markdownParity.testing';

describe('the agent markdown parity corpus', () => {
  it('holds what the import answers now (pnpm run gen:markdown-parity rewrites it)', () => {
    const stored = storedCases();
    const now = parityCases();
    expect(now.map(({ name, source }) => [name, source])).toEqual(
      stored.map(({ name, source }) => [name, source])
    );
    // As JSON text: the Rust import is held to its key order too.
    for (const [index, { name, result }] of now.entries()) {
      expect(JSON.stringify(result), name).toBe(
        JSON.stringify(stored[index].result)
      );
    }
  }, 60_000);

  it("holds remark-emoji's shortcodes as the Rust import's table", () => {
    expect(readFileSync(EMOJI_TABLE, 'utf8')).toBe(emojiTable());
  });
});
