import { expect, it } from 'vitest';
import type { MCPConnection, MCPWorkspaceCall } from '@/api/types';
import { m } from '@/i18n';
import {
  appHost,
  appLabel,
  callAction,
  callPlace,
  callTime,
  latestPerApp,
} from './labels';

const CIMD = 'https://claude.ai/oauth/mcp-oauth-client-metadata';

// Connection rows hold no client name until its metadata is read.
it('names an app by its metadata name, else its CIMD host, else its id', () => {
  expect(appLabel({ clientId: CIMD, clientName: 'Claude' })).toBe('Claude');
  expect(appHost({ clientId: CIMD, clientName: 'Claude' })).toBe('claude.ai');
  expect(appLabel({ clientId: CIMD, clientName: null })).toBe('claude.ai');
  expect(appHost({ clientId: CIMD, clientName: null })).toBeUndefined();
  expect(appLabel({ clientId: 'oac_2pW8', clientName: null })).toBe('oac_2pW8');
});

it("keeps each app's newest connection", () => {
  const row = (id: string, clientId: string) =>
    ({ clientId, id }) as MCPConnection;
  expect(
    latestPerApp([row('c3', CIMD), row('c2', 'oac_1'), row('c1', CIMD)]).map(
      ({ id }) => id
    )
  ).toEqual(['c3', 'c2']);
});

it('dates a call by today, yesterday or its day', () => {
  const now = new Date(2026, 11, 2, 15, 0);
  const at = (month: number, day: number, hour: number) =>
    new Date(2026, month, day, hour, 5).toISOString();
  expect(callTime(at(11, 2, 14), now)).toBe(
    m.mcp_activity_today({ time: '14:05' })
  );
  expect(callTime(at(11, 1, 18), now)).toBe(
    m.mcp_activity_yesterday({ time: '18:05' })
  );
  expect(callTime(at(10, 29, 9), now)).toBe('29 Nov, 09:05');
});

const call = (row: Partial<MCPWorkspaceCall>) =>
  ({
    itemKind: null,
    kind: 'read',
    operation: null,
    outcome: 'succeeded',
    workspaceId: 'ws_1',
    workspaceName: 'Biology 101',
    ...row,
  }) as MCPWorkspaceCall;

// todo-mcp.md §5: the tools whose calls record activity (the bank and
// account reads record none), and the operations a settled write names.
const READS = [
  'list_workspaces',
  'list_files',
  'list_chats',
  'search',
  'fetch',
  'view_pages',
  'inspect_office_document',
  'download_file',
];
const WRITE_TOOLS = [
  'save_workspace',
  'save_topic',
  'create_note',
  'save_questions',
  'save_flashcards',
  'edit_document',
  'update_item',
  'trash_item',
  'restore_item',
  'copy_bank_questions',
  'create_upload_link',
  'retry_processing',
  'copy_item',
];
const OPERATIONS = [
  'create_workspace',
  'update_workspace',
  'create_topic',
  'update_topic',
  'delete_topic',
  'update_item',
  'trash',
  'restore',
  'copy_bank_questions',
  'create_upload_link',
  'upload',
  'retry_processing',
  'copy_item',
  'create_material',
  'edit_document',
];

it('gives every tool that records activity a phrase of its own', () => {
  for (const tool of READS) expect(callAction(call({ tool }))).not.toBe(tool);
  for (const operation of OPERATIONS)
    expect(
      callAction(call({ kind: 'write', operation, tool: 'any' }))
    ).not.toBe(operation);
  for (const tool of WRITE_TOOLS)
    expect(
      callAction(
        call({ kind: 'write', operation: tool, outcome: 'unknown', tool })
      )
    ).not.toBe(tool);
});

it('reads a chat list_chats names, and an upload link for a note', () => {
  expect(callAction(call({ itemKind: 'chat', tool: 'list_chats' }))).toBe(
    m.mcp_activity_read()
  );
  expect(
    callAction(
      call({
        itemKind: 'material',
        kind: 'write',
        operation: 'create_upload_link',
        tool: 'create_upload_link',
      })
    )
  ).toBe(m.mcp_activity_upload_link_for());
});

it("places a call by its item's kind and workspace", () => {
  expect(callPlace(call({ itemKind: 'file' }))).toBe('File · Biology 101');
  expect(callPlace(call({ workspaceId: null, workspaceName: null }))).toBe(
    m.mcp_activity_no_workspace()
  );
  expect(callPlace(call({ workspaceName: null }))).toBe(
    m.mcp_activity_left_workspace()
  );
  expect(callPlace(call({ outcome: 'unknown', workspaceId: null }))).toBe(
    m.mcp_activity_unknown()
  );
});
