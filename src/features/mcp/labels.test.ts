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

// Connection rows hold no client name until its metadata is read; a
// recognised app goes by its product name, whatever name it registered.
it('names an app by its official name, else its metadata name, else its CIMD host, else its id', () => {
  const app = (clientId: string, clientName: string | null) => ({
    clientApp: null,
    clientId,
    clientName,
  });
  expect(appLabel(app(CIMD, 'Claude'))).toBe('Claude');
  expect(appHost(app(CIMD, 'Claude'))).toBe('claude.ai');
  expect(appLabel(app(CIMD, null))).toBe('claude.ai');
  expect(appHost(app(CIMD, null))).toBeUndefined();
  expect(appLabel(app('oac_2pW8', null))).toBe('oac_2pW8');
  expect(
    appLabel({
      clientApp: 'cursor',
      clientId: 'oac_2pW8',
      clientName: 'Cursor (Capy)',
    })
  ).toBe('Cursor');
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
    materialKind: null,
    operation: null,
    outcome: 'succeeded',
    pages: null,
    workspaceId: 'ws_1',
    workspaceName: 'Biology 101',
    ...row,
  }) as MCPWorkspaceCall;

// todo-mcp.md §5: the tools whose calls record activity (the bank and
// account reads record none), and the operations a succeeded write names.
const READS = [
  'list_workspaces',
  'list_files',
  'list_chats',
  'search',
  'fetch',
  'view_pages',
  'download_file',
  'list_assignments',
  'get_assignment',
  'get_study',
  'list_attempts',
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
  'copy_to_bank',
  'duplicate_bank',
  'create_bank',
  'update_bank',
  'remove_bank_questions',
  'save_bank_questions',
  'create_upload_link',
  'upload',
  'retry_processing',
  'copy_item',
  'create_material',
  'edit_document',
  'create_assignment',
  'update_assignment',
  'publish_assignment',
  'republish_assignment',
  'close_assignment',
  'reopen_assignment',
  'release_grades',
  'set_done',
  'set_not_done',
  'set_marks',
  'set_grade',
  'send_feedback',
  'delete_assignment',
];
// A write whose outcome is unknown: the tool's name as its operation (upload
// for an upload link's upload), aimed at an item or at none (a create, or a
// pipeline write that named no item).
const UNKNOWN: [string, MCPWorkspaceCall['itemKind'][]][] = [
  ['save_workspace', ['workspace', null]],
  ['save_topic', ['topic', null]],
  ['create_note', [null]],
  ['save_questions', ['material', 'item_bank', null]],
  ['save_bank', ['item_bank', null]],
  ['save_flashcards', ['material', null]],
  ['edit_document', ['material', null]],
  ['update_item', ['file']],
  ['trash_item', ['file']],
  ['restore_item', ['file']],
  ['copy_bank_questions', ['material', 'item_bank', null]],
  ['create_upload_link', ['material', null]],
  ['upload', ['material', null]],
  ['retry_processing', ['file']],
  ['copy_item', ['file']],
  ['save_assignment', ['assignment', null]],
  ['set_assignment_state', ['assignment']],
  ['set_marks', ['assignment', null]],
  ['delete_assignment', ['assignment']],
];

it('gives every tool that records activity a phrase of its own', () => {
  for (const tool of READS) expect(callAction(call({ tool }))).not.toBe(tool);
  for (const operation of OPERATIONS)
    expect(
      callAction(call({ kind: 'write', operation, tool: 'any' }))
    ).not.toBe(operation);
  for (const [operation, kinds] of UNKNOWN)
    for (const itemKind of kinds)
      expect(
        callAction(
          call({
            itemKind,
            kind: 'write',
            operation,
            outcome: 'unknown',
            tool: 'any',
          })
        )
      ).not.toBe(operation);
});

it('words a write that may not have finished as tried', () => {
  const edit = (row: Partial<MCPWorkspaceCall>) =>
    call({
      kind: 'write',
      operation: 'edit_document',
      tool: 'edit_document',
      ...row,
    });
  expect(callAction(edit({ itemKind: 'material', outcome: 'unknown' }))).toBe(
    'Tried to edit'
  );
  expect(callPlace(edit({ outcome: 'unknown' }))).toBe(
    m.mcp_activity_unknown()
  );
});

it("reads an upload link's upload as an upload", () => {
  const upload = (outcome: MCPWorkspaceCall['outcome']) =>
    callAction(
      call({
        kind: 'write',
        operation: 'upload',
        outcome,
        tool: 'create_upload_link',
      })
    );
  expect(upload('unknown')).toBe('Tried to upload a file');
  expect(upload('succeeded')).toBe(m.mcp_activity_uploaded());
});

it('names the pages a page view showed', () => {
  const view = (pages: number[]) =>
    callAction(call({ itemKind: 'file', pages, tool: 'view_pages' }));
  expect(view([3])).toBe('Viewed page 3 of');
  expect(view([3, 4])).toBe('Viewed pages 3–4 of');
  expect(view([1, 3, 4, 7])).toBe('Viewed pages 1, 3–4, and 7 of');
  expect(
    callAction(
      call({ itemKind: 'assignment', pages: [2], tool: 'get_assignment' })
    )
  ).toBe('Viewed page 2 of');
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

it("reads a member's answer and a result as the study reads name them", () => {
  expect(callAction(call({ itemKind: 'material', tool: 'get_study' }))).toBe(
    "Viewed a member's answer in"
  );
  expect(
    callAction(call({ itemKind: 'material', tool: 'list_attempts' }))
  ).toBe('Viewed a result of');
  expect(callAction(call({ tool: 'list_attempts' }))).toBe('Viewed history');
});

it("places a call by its item's kind and workspace", () => {
  expect(callPlace(call({ itemKind: 'file' }))).toBe('File · Biology 101');
  expect(callPlace(call({ itemKind: 'assignment' }))).toBe(
    'Assignment · Biology 101'
  );
  expect(callPlace(call({ itemKind: 'material', materialKind: 'note' }))).toBe(
    'Note · Biology 101'
  );
  expect(callPlace(call({ itemKind: 'material', materialKind: 'quiz' }))).toBe(
    'Quiz · Biology 101'
  );
  expect(
    callPlace(call({ itemKind: 'material', materialKind: 'flashcards' }))
  ).toBe('Flashcards · Biology 101');
  expect(callPlace(call({ workspaceId: null, workspaceName: null }))).toBe(
    m.mcp_activity_no_workspace()
  );
  expect(callPlace(call({ workspaceName: null }))).toBe(
    m.mcp_activity_left_workspace()
  );
});

it('names a graded quiz and an assignment by their own kinds', () => {
  const place = (assignmentKind: MCPWorkspaceCall['assignmentKind']) =>
    callPlace(
      call({ assignmentKind, itemKind: 'assignment', tool: 'get_assignment' })
    );
  expect(place('marked')).toBe(
    m.mcp_activity_place({
      kind: m.assignment_kind_marked(),
      place: 'Biology 101',
    })
  );
  expect(place('unmarked')).toBe(
    m.mcp_activity_place({
      kind: m.assignment_kind_assignment(),
      place: 'Biology 101',
    })
  );
});
