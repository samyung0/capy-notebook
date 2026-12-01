import { HttpResponse, http } from 'msw';
import type { MCPConnection, MCPWorkspaceCall } from '@/api/types';
import * as db from './db';
import { mockPage } from './paging';

/** Outside agents in mock mode: Settings → Connected apps and Biology 101's
 * Agent activity, after the boards (Main, ActivityA). Names and logos stay
 * null as the server has them until client metadata is read, so rows show a
 * CIMD URL's host or a DCR id. */

const MINUTE = 60_000;
const ago = (minutes: number) =>
  new Date(Date.now() - minutes * MINUTE).toISOString();
const DAY = 24 * 60;

const CLAUDE = 'https://claude.ai/oauth/mcp-oauth-client-metadata';
const CLAUDE_CODE = 'oac_2pW8mVb1kQzR7cLd';
const CHATGPT = 'https://chatgpt.com/oauth/client-metadata.json';
const CURSOR = 'https://cursor.com/oauth/client-metadata.json';

const connection = (
  id: string,
  clientId: string,
  scopes: string[],
  lastUsed: number,
  revoked?: number
): MCPConnection => ({
  clientId,
  clientLogoUrl: null,
  clientName: null,
  createdAt: ago(40 * DAY),
  id,
  lastUsedAt: ago(lastUsed),
  registration: clientId.startsWith('https://') ? 'cimd' : 'dcr',
  revokedAt: revoked === undefined ? null : ago(revoked),
  scopes,
  state: 'live',
});

const READ_WRITE = ['capy:read', 'capy:write'];

// Newest first, as the server lists them; ChatGPT's older revoked row is
// history the page leaves out.
const connections: MCPConnection[] = [
  connection('mcpc_claude', CLAUDE, READ_WRITE, 12),
  connection('mcpc_claude_code', CLAUDE_CODE, READ_WRITE, DAY + 60),
  connection('mcpc_chatgpt', CHATGPT, ['capy:read'], 9 * DAY, 8 * DAY),
  connection('mcpc_cursor', CURSOR, READ_WRITE, 41 * DAY),
  connection('mcpc_chatgpt_old', CHATGPT, ['capy:read'], 20 * DAY, 19 * DAY),
];

/** The state the server derives: revoked, or lapsed after 30 unused days. */
const withState = (row: MCPConnection): MCPConnection => ({
  ...row,
  state: row.revokedAt
    ? 'revoked'
    : Date.now() - Date.parse(row.lastUsedAt) > 30 * DAY * MINUTE
      ? 'lapsed'
      : 'live',
});

const PEOPLE = [
  { id: 'u_mock_priya', name: 'Priya Nair' },
  { id: 'u_mock_aiko', name: 'Aiko Tanaka' },
  { id: 'u_mock_collaborator', name: 'Morgan Lee' },
  { id: 'u_mock_tom', name: 'Ben Lee' },
];
const app = (clientId: string, connectionId: string) => ({
  clientId,
  connectionId,
});
const CLAUDE_APP = app(CLAUDE, 'mcpc_claude');
const CLAUDE_CODE_APP = app(CLAUDE_CODE, 'mcpc_claude_code');
const CHATGPT_APP = app(CHATGPT, 'mcpc_chatgpt');
const READS: [tool: string, itemId: string | null][] = [
  ['fetch', 'f_1'],
  ['download_file', 'f_1'],
  ['view_pages', 'f_1'],
  ['search', null],
  ['fetch', 'f_3'],
  ['list_files', null],
  ['inspect_office_document', 'f_5'],
];

/** 70 reads, one every 4 hours from each app's last use back, so the list
 * loads a second page: Claude's, then Claude Code's from a day ago, then
 * ChatGPT's before its revoke. */
const bioCalls: MCPWorkspaceCall[] = Array.from({ length: 70 }, (_, i) => {
  const minutes = 12 + i * 4 * 60;
  const by =
    minutes >= 9 * DAY
      ? CHATGPT_APP
      : minutes > DAY + 60 && i % 2
        ? CLAUDE_CODE_APP
        : CLAUDE_APP;
  const person =
    i % 5 === 4 ? { id: db.user.id, name: db.user.name } : PEOPLE[i % 4];
  const [tool, itemId] = READS[i % READS.length];
  return {
    at: ago(minutes),
    callId: `mcall_${i.toString(16).padStart(24, '0')}`,
    clientId: by.clientId,
    clientName: null,
    connectionId: by.connectionId,
    id: String(70 - i),
    itemId,
    itemKind: itemId ? 'file' : null,
    itemName: null,
    kind: 'read',
    operation: null,
    outcome: 'succeeded',
    tool,
    userId: person.id,
    userName: person.name,
    workspaceId: 'ws_bio',
    workspaceName: 'Biology 101',
  };
});

export const mcpHandlers = [
  http.get('/api/mcp-connections', () =>
    HttpResponse.json(connections.map(withState))
  ),
  http.post('/api/mcp-connections/:id/revoke', ({ params }) => {
    const row = connections.find((c) => c.id === params.id);
    if (!row) return new HttpResponse(null, { status: 404 });
    row.revokedAt ??= new Date().toISOString();
    return HttpResponse.json(withState(row));
  }),
  // Only an app's newest connection, once revoked or lapsed, reconnects, as a
  // new row with the same client.
  http.post('/api/mcp-connections/:id/reconnect', ({ params }) => {
    const row = connections.find((c) => c.id === params.id);
    if (!row) return new HttpResponse(null, { status: 404 });
    const newest = connections.find((c) => c.clientId === row.clientId);
    if (newest !== row || withState(row).state === 'live')
      return HttpResponse.json(
        {
          code: 'connection_not_reconnectable',
          message:
            "only an app's newest connection, once revoked or lapsed, can be reconnected",
        },
        { status: 409 }
      );
    const now = new Date().toISOString();
    const created: MCPConnection = {
      ...row,
      createdAt: now,
      id: db.uid('mcpc'),
      lastUsedAt: now,
      revokedAt: null,
    };
    connections.unshift(created);
    return HttpResponse.json(withState(created), { status: 201 });
  }),
  // The owner's alone; anyone else gets 404, as the server answers.
  http.get('/api/workspaces/:id/mcp-calls', ({ params, request }) => {
    const ws = db.workspaces.find((w) => w.id === params.id);
    if (ws?.role !== 'owner') return new HttpResponse(null, { status: 404 });
    return HttpResponse.json(
      mockPage(ws.id === 'ws_bio' ? bioCalls : [], request)
    );
  }),
];
