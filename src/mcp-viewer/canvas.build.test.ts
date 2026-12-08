import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { expect, it } from 'vitest';
import { buildCanvasViewer, VIEWER_PAGE } from '../../scripts/build-mcp-viewer';

const digest = (text: string) =>
  createHash('sha256').update(text).digest('hex');

// The Go server embeds the committed page; a change to the viewer, the preview or
// what they import needs `pnpm gen:mcp-viewer`.
it('the committed MCP canvas viewer is built from the current sources', async () => {
  const built = await buildCanvasViewer();
  expect(digest(built), 'run pnpm gen:mcp-viewer').toBe(
    digest(await readFile(VIEWER_PAGE, 'utf8'))
  );
}, 30_000);
