import { HttpResponse, http } from 'msw';
import type { MCPConnection, MCPWorkspaceCall } from '@/api/types';
import * as db from './db';
import { mockPage } from './paging';

/** Outside agents in mock mode: Settings → Connected apps with each app's
 * Recent activity, and Biology 101's Agent activity, after the boards (Main,
 * ConnectedActivity, ActivityA). Names and logos stay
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

type Person = { id: string; name: string };
const YOU: Person = { id: db.user.id, name: db.user.name };
const PRIYA: Person = { id: 'u_mock_priya', name: 'Priya Nair' };
const AIKO: Person = { id: 'u_mock_aiko', name: 'Aiko Tanaka' };
const MORGAN: Person = { id: 'u_mock_collaborator', name: 'Morgan Lee' };
const BEN: Person = { id: 'u_mock_tom', name: 'Ben Lee' };

/** An app by its client id and the key its connections' ids carry: yours are
 * the rows above, a member's are their own. */
const APPS = {
  chatgpt: CHATGPT,
  claude: CLAUDE,
  claude_code: CLAUDE_CODE,
  cursor: CURSOR,
} as const;
type App = keyof typeof APPS;

type ItemKind = NonNullable<MCPWorkspaceCall['itemKind']>;

const READS = ['fetch', 'download_file', 'view_pages', 'fetch'];
const MEMBER_APPS: App[] = ['claude', 'chatgpt', 'cursor', 'claude'];

/** One call as seeded; names are read when the list is served. */
type Seed = {
  minutes: number;
  by: Person;
  app: App;
  tool: string;
  /** A write's operation: the tool's name while its outcome is unknown. */
  write?: string;
  unknown?: boolean;
  /** Null outside workspaces. */
  workspaceId?: string | null;
  item?: [ItemKind, string];
};

/** Reads and writes in Biology 101 and around it, newest first: every kind of
 * row the lists show, with a gone file, topic and material and another
 * member's chat, then reads enough for second pages. */
const seeds: Seed[] = [
  {
    app: 'claude',
    by: PRIYA,
    item: ['material', 'qz_1'],
    minutes: 12,
    tool: 'edit_document',
    write: 'edit_document',
  },
  {
    app: 'claude',
    by: PRIYA,
    item: ['material', 'qz_1'],
    minutes: 14,
    tool: 'fetch',
  },
  {
    app: 'claude',
    by: YOU,
    item: ['file', 'f_6'],
    minutes: 30,
    tool: 'fetch',
    workspaceId: 'ws_calc',
  },
  {
    app: 'chatgpt',
    by: AIKO,
    item: ['file', 'f_1'],
    minutes: 40,
    tool: 'view_pages',
  },
  {
    app: 'chatgpt',
    by: AIKO,
    item: ['file', 'f_1'],
    minutes: 42,
    tool: 'download_file',
  },
  {
    app: 'claude',
    by: YOU,
    minutes: 50,
    tool: 'save_questions',
    unknown: true,
    workspaceId: null,
    write: 'save_questions',
  },
  {
    app: 'claude',
    by: YOU,
    item: ['material', 'dk_1'],
    minutes: 55,
    tool: 'save_flashcards',
    write: 'create_material',
  },
  { app: 'cursor', by: MORGAN, minutes: 70, tool: 'search' },
  {
    app: 'claude',
    by: YOU,
    item: ['file', 'f_4'],
    minutes: 95,
    tool: 'create_upload_link',
    write: 'upload',
  },
  {
    app: 'claude',
    by: YOU,
    minutes: 96,
    tool: 'create_upload_link',
    write: 'create_upload_link',
  },
  {
    app: 'claude',
    by: YOU,
    item: ['file', 'f_standalone_md'],
    minutes: 110,
    tool: 'create_upload_link',
    workspaceId: null,
    write: 'upload',
  },
  {
    app: 'claude',
    by: BEN,
    item: ['file', 'f_gone'],
    minutes: 130,
    tool: 'trash_item',
    write: 'trash',
  },
  {
    app: 'claude',
    by: YOU,
    item: ['topic', 'ch_2'],
    minutes: 160,
    tool: 'save_topic',
    write: 'create_topic',
  },
  {
    app: 'chatgpt',
    by: AIKO,
    item: ['chat', 'conv_aiko'],
    minutes: 200,
    tool: 'list_chats',
  },
  {
    app: 'claude',
    by: PRIYA,
    item: ['file', 'f_2'],
    minutes: 240,
    tool: 'inspect_office_document',
  },
  {
    app: 'cursor',
    by: MORGAN,
    item: ['file', 'f_3'],
    minutes: 300,
    tool: 'update_item',
    write: 'update_item',
  },
  {
    app: 'cursor',
    by: MORGAN,
    item: ['file', 'f_5'],
    minutes: 360,
    tool: 'restore_item',
    write: 'restore',
  },
  {
    app: 'claude',
    by: PRIYA,
    item: ['material', 'qz_1'],
    minutes: 420,
    tool: 'copy_bank_questions',
    write: 'copy_bank_questions',
  },
  {
    app: 'claude',
    by: BEN,
    item: ['file', 'f_8'],
    minutes: 480,
    tool: 'retry_processing',
    write: 'retry_processing',
  },
  {
    app: 'chatgpt',
    by: AIKO,
    item: ['material', 'mat_1'],
    minutes: 540,
    tool: 'copy_item',
    write: 'copy_item',
  },
  {
    app: 'claude',
    by: PRIYA,
    item: ['material', 'mat_gone'],
    minutes: 600,
    tool: 'create_note',
    write: 'create_material',
  },
  {
    app: 'claude',
    by: YOU,
    item: ['material', 'mat_1'],
    minutes: 650,
    tool: 'create_upload_link',
    write: 'create_upload_link',
  },
  { app: 'claude', by: YOU, minutes: 700, tool: 'list_files' },
  { app: 'claude', by: YOU, minutes: 760, tool: 'list_workspaces' },
  {
    app: 'claude',
    by: PRIYA,
    item: ['topic', 'ch_gone'],
    minutes: 800,
    tool: 'save_topic',
    write: 'delete_topic',
  },
  {
    app: 'claude',
    by: YOU,
    item: ['workspace', 'ws_bio'],
    minutes: 900,
    tool: 'save_workspace',
    write: 'update_workspace',
  },
  // Reads every 2 hours from 16 hours back to 9 days, every other one yours
  // and mostly through Claude, so its Recent activity loads a second page.
  ...Array.from({ length: 100 }, (_, i): Seed => {
    const member = [PRIYA, AIKO, MORGAN, BEN][(i >> 1) % 4];
    return {
      app:
        i % 2 ? MEMBER_APPS[(i >> 1) % 4] : i % 10 ? 'claude' : 'claude_code',
      by: i % 2 ? member : YOU,
      item: ['file', `f_${(i % 5) + 1}`],
      minutes: 16 * 60 + i * 120,
      tool: READS[i % READS.length],
    };
  }),
  // Your ChatGPT's reads before its revoke 8 days ago.
  ...Array.from(
    { length: 6 },
    (_, i): Seed => ({
      app: 'chatgpt',
      by: YOU,
      item: ['file', `f_${(i % 5) + 1}`],
      minutes: 9 * DAY + 60 + i * 8 * 60,
      tool: READS[i % READS.length],
    })
  ),
];

/** The item's current name as the reader may see it; null once it is gone
 * or another member's chat. */
function itemName([kind, id]: [ItemKind, string]): string | null {
  if (kind === 'file') return db.files.find((f) => f.id === id)?.name ?? null;
  if (kind === 'material')
    return db.materials.find((m) => m.id === id)?.title ?? null;
  if (kind === 'topic') return db.topics.find((t) => t.id === id)?.name ?? null;
  if (kind === 'workspace')
    return db.workspaces.find((w) => w.id === id)?.name ?? null;
  if (kind === 'chat')
    return db.conversations.find((c) => c.id === id)?.title ?? null;
  return null;
}

/** A material's kind beside its name, as the server gives it; null for
 * other items and once the name is gone. */
function materialKind([kind, id]: [ItemKind, string]) {
  if (kind !== 'material') return null;
  return db.materials.find((m) => m.id === id)?.kind ?? null;
}

/** The rows as the server lists them, names read now. */
const calls = (): MCPWorkspaceCall[] =>
  seeds.map((seed, i) => {
    const workspaceId = seed.unknown
      ? null
      : seed.workspaceId === undefined
        ? 'ws_bio'
        : seed.workspaceId;
    return {
      at: ago(seed.minutes),
      callId: `mcall_${i.toString(16).padStart(24, '0')}`,
      clientId: APPS[seed.app],
      clientName: null,
      connectionId:
        seed.by === YOU ? `mcpc_${seed.app}` : `mcpc_${seed.app}_${seed.by.id}`,
      id: String(seeds.length - i),
      itemId: seed.item?.[1] ?? null,
      itemKind: seed.item?.[0] ?? null,
      itemName: seed.item ? itemName(seed.item) : null,
      kind: seed.write ? 'write' : 'read',
      materialKind: seed.item ? materialKind(seed.item) : null,
      operation: seed.write ?? null,
      outcome: seed.unknown ? 'unknown' : 'succeeded',
      pages: seed.tool === 'view_pages' ? [3, 4] : null,
      tool: seed.tool,
      userId: seed.by.id,
      userName: seed.by.name,
      workspaceId,
      workspaceName:
        db.workspaces.find((w) => w.id === workspaceId)?.name ?? null,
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
    const search = new URL(request.url).searchParams;
    const userId = search.get('userId');
    const clientId = search.get('clientId');
    return HttpResponse.json(
      mockPage(
        calls().filter(
          (call) =>
            call.workspaceId === ws.id &&
            (!userId || call.userId === userId) &&
            (!clientId || call.clientId === clientId)
        ),
        request
      )
    );
  }),
  // Your own calls through one of your connections; another's is 404.
  http.get('/api/mcp-connections/:id/calls', ({ params, request }) => {
    if (!connections.some((c) => c.id === params.id))
      return new HttpResponse(null, { status: 404 });
    return HttpResponse.json(
      mockPage(
        calls().filter(
          (call) => call.connectionId === params.id && call.userId === YOU.id
        ),
        request
      )
    );
  }),
];
