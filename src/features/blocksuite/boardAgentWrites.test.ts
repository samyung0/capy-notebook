import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { fromBase64 } from './base64';
import { checkSavedBoard } from './boardLoad';
import { drawBoardPreview } from './boardPreview';

/** Boards the collaboration server's agent writer made (`board_agent`,
 * `CAPY_WRITE_AGENT_BOARDS=1` rewrites them): what an MCP agent's edits store
 * must open in the editor as BlockSuite's own writes do. */
const FIXTURE = new URL(
  '../../../collaboration-rs/crates/server/fixtures/agent-boards.json',
  import.meta.url
);
const { boards } = JSON.parse(readFileSync(FIXTURE, 'utf8')) as {
  boards: { name: string; state: string }[];
};

it.each(boards)('the board rules take the agent board $name', ({ state }) => {
  const { misfits } = checkSavedBoard(fromBase64(state), 'workspace');
  expect(misfits).toEqual([]);
  expect(
    drawBoardPreview(state, { height: 600, width: 800 }, 'workspace')
  ).toContain('<svg');
});

it('the agent boards hold every kind an agent may add', () => {
  const elements = new Set<string>();
  const blocks = new Set<string>();
  for (const { state } of boards) {
    const saved = checkSavedBoard(fromBase64(state), 'workspace');
    for (const element of Object.values(saved.elements))
      elements.add(element.type as string);
    for (const block of Object.values(saved.blocks))
      blocks.add(block['sys:flavour'] as string);
  }
  expect([...elements].sort()).toEqual(
    [
      'chart',
      'connector',
      'formula',
      'group',
      'mindmap',
      'plane',
      'shape',
      'solid',
      'text',
    ].sort()
  );
  for (const flavour of [
    'affine:note',
    'affine:paragraph',
    'affine:list',
    'affine:image',
    'affine:embed-capy-link',
    'affine:embed-capy-material',
    'affine:embed-capy-picture',
  ])
    expect(blocks).toContain(flavour);
});
