import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import type { MCPWorkspaceCall } from '@/api/types';
import { m } from '@/i18n';
import { CallText } from './CallText';

// A link's path with its params and search filled in.
vi.mock('@tanstack/react-router', () => ({
  Link: ({
    children,
    params = {},
    search = {},
    to,
  }: {
    children: ReactNode;
    params?: Record<string, string>;
    search?: Record<string, string>;
    to: string;
  }) => (
    <a
      href={`${to.replace(/\$(\w+)/g, (_, key: string) => params[key])}?${new URLSearchParams(search)}`}
    >
      {children}
    </a>
  ),
}));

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

it("links an assignment to its class's Assignments page", () => {
  const html = text(
    <CallText
      call={call({
        itemId: 'asg_1',
        itemKind: 'assignment',
        itemName: 'Osmosis check',
        tool: 'get_assignment',
        workspaceId: 'ws_bio',
      })}
    />
  );
  expect(html).toContain(
    'href="/workspaces/ws_bio/assignments?assignment=asg_1"'
  );
  expect(html).toContain('Osmosis check');
});
