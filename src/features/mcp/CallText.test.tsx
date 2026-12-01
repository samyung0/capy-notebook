import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import type { MCPWorkspaceCall } from '@/api/types';
import { m } from '@/i18n';
import { CallText } from './CallText';

const call = (row: Partial<MCPWorkspaceCall>) =>
  ({
    kind: 'read',
    outcome: 'succeeded',
    tool: 'fetch',
    ...row,
  }) as MCPWorkspaceCall;

// The markup's text, its apostrophes unescaped.
const text = (node: React.ReactElement) =>
  renderToStaticMarkup(node).replaceAll('&#x27;', "'");

it('names a gone item by its kind, never its id', () => {
  const html = text(
    <CallText
      call={call({ itemId: 'f_9', itemKind: 'file', itemName: null })}
    />
  );
  expect(html).toContain(m.mcp_activity_gone_file());
  expect(html).not.toContain('f_9');
});

it('names an item by its current name', () => {
  const html = text(
    <CallText
      call={call({
        itemId: 'ch_1',
        itemKind: 'topic',
        itemName: 'Cell structure',
        kind: 'write',
        operation: 'create_topic',
        tool: 'save_topic',
      })}
    />
  );
  expect(html).toContain(m.mcp_activity_created());
  expect(html).toContain('Cell structure');
});

it('names the item a write that may not have finished aimed at', () => {
  const html = text(
    <CallText
      call={call({
        itemId: 'ch_1',
        itemKind: 'topic',
        itemName: 'Cell structure',
        kind: 'write',
        operation: 'save_topic',
        outcome: 'unknown',
        tool: 'save_topic',
      })}
    />
  );
  expect(html).toContain(m.mcp_activity_tried_save());
  expect(html).toContain('Cell structure');
});
