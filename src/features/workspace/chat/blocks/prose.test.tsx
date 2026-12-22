import { renderToStaticMarkup } from 'react-dom/server';
import { beforeAll, expect, it } from 'vitest';
import { loadProse, Prose } from './text';

/* Raw HTML in an answer goes through Streamdown's rehype-raw, which drives
   parse5's own parser: a hast-util-raw built for another parse5 major dropped
   the text after an open tag (Epo 2026-12-22, "Bump the hast pair"). */

beforeAll(loadProse);

it.each([
  ['<div>Answer: 42', 'Answer: 42'],
  ['<div>x = 1</div> ok', ' ok'],
  ['<div>\nThe result is 10.\n\n- next', 'The result is 10.'],
])('keeps the text around raw HTML in %j', (text, kept) => {
  expect(renderToStaticMarkup(<Prose text={text} />)).toContain(kept);
});
