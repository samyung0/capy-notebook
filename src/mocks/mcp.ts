import { HttpResponse, http } from 'msw';
import type {
  MCPConnection,
  MCPConnectionList,
  MCPWorkspaceCall,
} from '@/api/types';
import { assignmentKind, assignmentTitle } from './assignments';
import * as db from './db';
import { mockPage } from './paging';

/** Outside agents in mock mode: Settings → Connected apps with each app's
 * Recent activity, and Biology 101's Agent activity, after the boards (Main,
 * ConnectedActivity, ActivityA). Names and apps as the server has them once
 * it has read each client's metadata: Claude, Claude Code and ChatGPT by
 * their CIMD URLs, Cursor by its DCR redirects, and one DCR app it cannot
 * place, which keeps its own name and a letter. */

const MINUTE = 60_000;
const ago = (minutes: number) =>
  new Date(Date.now() - minutes * MINUTE).toISOString();
const DAY = 24 * 60;

const CLAUDE = 'https://claude.ai/oauth/mcp-oauth-client-metadata';
const CLAUDE_CODE = 'https://claude.ai/oauth/claude-code-client-metadata';
const CHATGPT = 'https://chatgpt.com/oauth/client.json';
const CURSOR = 'oac_9fT2kLmQ4xRv8cBn';
const STUDY_BUDDY = 'oac_4mNq7Rk2Xw9pLs3V';

/** What the server read from each client's metadata. */
const CLIENTS: Record<
  string,
  Pick<MCPConnection, 'clientApp' | 'clientName'>
> = {
  [CHATGPT]: { clientApp: 'chatgpt', clientName: 'ChatGPT' },
  [CLAUDE]: { clientApp: 'claude', clientName: 'Claude' },
  [CLAUDE_CODE]: { clientApp: 'claude_code', clientName: 'Claude Code' },
  [CURSOR]: { clientApp: 'cursor', clientName: 'Cursor' },
  [STUDY_BUDDY]: { clientApp: null, clientName: 'Study Buddy' },
};

const connection = (
  id: string,
  clientId: string,
  scopes: string[],
  lastUsed: number,
  revoked?: number
): MCPConnection => ({
  ...CLIENTS[clientId],
  clientId,
  clientLogoUrl: null,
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
  connection('mcpc_study_buddy', STUDY_BUDDY, ['capy:read'], 3 * DAY),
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
// Only in history past the first page, so the Member filter needs the
// filters route to offer him.
const LEO: Person = { id: 'u_mock_leo', name: 'Leo Martin' };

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
  /** Your connection when not the app's newest. */
  connection?: string;
  tool: string;
  /** A write's operation: the tool's name when its outcome is unknown
   * (upload for an upload link's upload). */
  write?: string;
  outcome?: 'unknown';
  /** Null outside workspaces, and for an unknown write that named none. */
  workspaceId?: string | null;
  item?: [ItemKind, string];
  /** view_pages's; [3, 4] unless given. */
  pages?: number[];
};

/** Reads and writes in Biology 101 and around it: every kind of row the
 * lists show, with unknown writes, a gone file, topic and material and
 * another member's chat, then reads enough for second pages. */
const seeds: Seed[] = [
  // A pipeline write that may not have finished and named no workspace.
  {
    app: 'claude',
    by: YOU,
    minutes: 2,
    outcome: 'unknown',
    tool: 'save_questions',
    workspaceId: null,
    write: 'save_questions',
  },
  // Feedback to Capy's developers, outside workspaces.
  {
    app: 'claude',
    by: YOU,
    minutes: 3,
    tool: 'send_feedback',
    workspaceId: null,
    write: 'send_feedback',
  },
  {
    app: 'claude',
    by: PRIYA,
    item: ['topic', 'ch_1'],
    minutes: 3,
    tool: 'save_topic',
    write: 'update_topic',
  },
  {
    app: 'claude',
    by: YOU,
    item: ['material', 'mat_note_bio_transport'],
    minutes: 6,
    tool: 'edit_document',
    write: 'edit_document',
  },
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
  // A class's assignment marked, its answers read first, and one published.
  {
    app: 'claude',
    by: YOU,
    item: ['assignment', 'as_inheritance'],
    minutes: 16,
    tool: 'set_assignment_state',
    write: 'publish_assignment',
  },
  {
    app: 'claude',
    by: YOU,
    item: ['assignment', 'as_genetics'],
    minutes: 18,
    tool: 'set_marks',
    write: 'set_marks',
  },
  {
    app: 'claude',
    by: YOU,
    item: ['assignment', 'as_genetics'],
    minutes: 20,
    tool: 'get_assignment',
  },
  {
    app: 'claude',
    by: YOU,
    minutes: 21,
    tool: 'list_assignments',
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
    item: ['material', 'qz_1'],
    minutes: 50,
    outcome: 'unknown',
    tool: 'save_questions',
    write: 'save_questions',
  },
  {
    app: 'claude',
    by: YOU,
    item: ['material', 'qz_1'],
    minutes: 52,
    tool: 'save_questions',
    write: 'create_material',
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
    minutes: 95.5,
    outcome: 'unknown',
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
    tool: 'download_file',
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
  // Page views show one page, a run, or pages with gaps.
  ...Array.from({ length: 100 }, (_, i): Seed => {
    const member = [PRIYA, AIKO, MORGAN, BEN][(i >> 1) % 4];
    return {
      app:
        i % 2 ? MEMBER_APPS[(i >> 1) % 4] : i % 10 ? 'claude' : 'claude_code',
      by: i % 2 ? member : YOU,
      item: ['file', `f_${(i % 5) + 1}`],
      minutes: 16 * 60 + i * 120,
      pages: [[7], [3, 4], [1, 3, 4, 7]][i % 3],
      tool: READS[i % READS.length],
    };
  }),
  {
    app: 'cursor',
    by: LEO,
    item: ['file', 'f_2'],
    minutes: 12 * DAY,
    tool: 'fetch',
  },
  // Your ChatGPT's reads through its first connection, revoked 19 days ago:
  // Recent activity lists them with the newest connection's.
  ...Array.from(
    { length: 3 },
    (_, i): Seed => ({
      app: 'chatgpt',
      by: YOU,
      connection: 'mcpc_chatgpt_old',
      item: ['file', `f_${i + 1}`],
      minutes: 20 * DAY + i * 60,
      tool: 'fetch',
    })
  ),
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
  if (kind === 'assignment') return assignmentTitle(id);
  return null;
}

/** A material's kind beside its name, as the server gives it; null for
 * other items and once the name is gone. */
function materialKind([kind, id]: [ItemKind, string]) {
  if (kind !== 'material') return null;
  return db.materials.find((m) => m.id === id)?.kind ?? null;
}

/** The rows as the server lists them, newest first, names read now. */
const calls = (): MCPWorkspaceCall[] =>
  [...seeds]
    .sort((a, b) => a.minutes - b.minutes)
    .map((seed, i) => {
      const workspaceId =
        seed.workspaceId === undefined ? 'ws_bio' : seed.workspaceId;
      return {
        assignmentKind:
          seed.item?.[0] === 'assignment' ? assignmentKind(seed.item[1]) : null,
        at: ago(seed.minutes),
        callId: `mcall_${i.toString(16).padStart(24, '0')}`,
        ...CLIENTS[APPS[seed.app]],
        clientId: APPS[seed.app],
        connectionId:
          seed.connection ??
          (seed.by === YOU
            ? `mcpc_${seed.app}`
            : `mcpc_${seed.app}_${seed.by.id}`),
        id: String(seeds.length - i),
        itemId: seed.item?.[1] ?? null,
        itemKind: seed.item?.[0] ?? null,
        itemName: seed.item ? itemName(seed.item) : null,
        kind: seed.write ? 'write' : 'read',
        materialKind: seed.item ? materialKind(seed.item) : null,
        operation: seed.write ?? null,
        outcome: seed.outcome ?? 'succeeded',
        pages: seed.tool === 'view_pages' ? (seed.pages ?? [3, 4]) : null,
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
    HttpResponse.json<MCPConnectionList>({
      connections: connections.map(withState),
      url: 'https://mcp.capynotebook.com/mcp',
    })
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
  // The owner's alone: everyone and every app with a call in the workspace
  // in the last 30 days, members by name and apps by client id.
  http.get('/api/workspaces/:id/mcp-calls/filters', ({ params }) => {
    const ws = db.workspaces.find((w) => w.id === params.id);
    if (ws?.role !== 'owner') return new HttpResponse(null, { status: 404 });
    const rows = calls().filter(
      (call) =>
        call.workspaceId === ws.id &&
        Date.now() - Date.parse(call.at) <= 30 * DAY * MINUTE
    );
    const members = new Map(rows.map((call) => [call.userId, call.userName]));
    const apps = new Set(rows.map((call) => call.clientId));
    return HttpResponse.json({
      apps: [...apps]
        .sort((a, b) => a.localeCompare(b))
        .map((clientId) => ({ clientId, ...CLIENTS[clientId] })),
      members: [...members]
        .sort(([, a], [, b]) => a.localeCompare(b))
        .map(([userId, userName]) => ({ userId, userName })),
    });
  }),
  // Your own calls through the app of one of your connections, across every
  // connection of yours to it; another's is 404.
  http.get('/api/mcp-connections/:id/calls', ({ params, request }) => {
    const row = connections.find((c) => c.id === params.id);
    if (!row) return new HttpResponse(null, { status: 404 });
    return HttpResponse.json(
      mockPage(
        calls().filter(
          (call) => call.clientId === row.clientId && call.userId === YOU.id
        ),
        request
      )
    );
  }),
];
