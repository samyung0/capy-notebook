import type { MCPConnection, MCPWorkspaceCall } from '@/api/types';
import {
  materialKindLabel,
  relativeTime,
} from '@/features/materials/MaterialListCard';
import {
  dayMonth,
  kindLabel,
  timeLabel,
} from '@/features/study/assignments/assignmentText';
import { getLocale, m } from '@/i18n';

/** A CIMD client id is its metadata document's https URL; a DCR id is the
 * opaque id Clerk issued. */
function clientHost(clientId: string): string | undefined {
  if (!clientId.startsWith('https://')) return;
  try {
    return new URL(clientId).host;
  } catch {}
}

type Client = Pick<MCPConnection, 'clientId' | 'clientName'>;

/** The app's own name once read from its metadata (a later phase); until then
 * what its id gives: a CIMD URL's host, else the id itself. */
export const appLabel = ({ clientId, clientName }: Client) =>
  clientName || clientHost(clientId) || clientId;

/** The host under the app's name, when the name is not already it. */
export function appHost(client: Client): string | undefined {
  const host = clientHost(client.clientId);
  return host === appLabel(client) ? undefined : host;
}

/** The scopes of the connection's latest call. */
export function accessLabel(scopes: string[]): string | undefined {
  if (scopes.includes('capy:write')) return m.mcp_access_read_write();
  if (scopes.includes('capy:read')) return m.mcp_access_read();
}

/** Each app once, by its newest connection: the list holds every connection
 * newest first, and only an app's newest can be reconnected. */
export function latestPerApp(connections: MCPConnection[]): MCPConnection[] {
  const seen = new Set<string>();
  return connections.filter(
    ({ clientId }) => !seen.has(clientId) && !!seen.add(clientId)
  );
}

const DAY = 86_400_000;
const dayStart = (at: Date) =>
  new Date(at.getFullYear(), at.getMonth(), at.getDate()).getTime();
const daysAgo = (iso: string, now: Date) =>
  Math.round((dayStart(now) - dayStart(new Date(iso))) / DAY);

/** "Last used 12 minutes ago", "Last used yesterday", "Last used 22 Nov". */
export function lastUsedText(iso: string, now = new Date()): string {
  const days = daysAgo(iso, now);
  if (days <= 0) return m.mcp_last_used({ when: relativeTime(iso) });
  if (days === 1) return m.mcp_last_used_yesterday();
  return m.mcp_last_used({ when: dayMonth(iso) });
}

/** "Today, 14:14", "Yesterday, 18:05", "29 Nov, 09:12". */
export function callTime(iso: string, now = new Date()): string {
  const days = daysAgo(iso, now);
  if (days <= 0) return m.mcp_activity_today({ time: timeLabel(iso) });
  if (days === 1) return m.mcp_activity_yesterday({ time: timeLabel(iso) });
  return m.mcp_activity_on_day({ day: dayMonth(iso), time: timeLabel(iso) });
}

/** "12 minutes ago", "Yesterday", "29 Nov": a connection's Recent activity
 * (mock ConnectedActivity). */
export function recentTime(iso: string, now = new Date()): string {
  const days = daysAgo(iso, now);
  if (days <= 0) return relativeTime(iso);
  if (days === 1) return m.mcp_recent_yesterday();
  return dayMonth(iso);
}

type Call = Pick<
  MCPWorkspaceCall,
  'itemKind' | 'kind' | 'operation' | 'outcome' | 'pages' | 'tool'
>;
type ItemKind = NonNullable<MCPWorkspaceCall['itemKind']>;

/** Every tool that records a read, by tool (bank and account reads sit in no
 * workspace and record none). */
const READS: Record<string, () => string> = {
  download_file: m.mcp_activity_downloaded,
  fetch: m.mcp_activity_read,
  get_assignment: m.mcp_activity_viewed,
  get_study: m.mcp_activity_viewed_study,
  inspect_office_document: m.mcp_activity_inspected,
  list_assignments: m.mcp_activity_listed_assignments,
  list_attempts: m.mcp_activity_viewed_history,
  list_chats: m.mcp_activity_listed_chats,
  list_files: m.mcp_activity_listed_files,
  list_workspaces: m.mcp_activity_viewed_workspace,
  search: m.mcp_activity_searched,
  view_pages: m.mcp_activity_viewed_pages,
};

/** A study read that names a material: get_study a member's answer in it,
 * list_attempts a result of it. */
const STUDY_ITEM_READS: Record<string, () => string> = {
  get_study: m.mcp_activity_viewed_member_answer,
  list_attempts: m.mcp_activity_viewed_result,
};

/** "Viewed page 3 of", "Viewed pages 3–4 of", "Viewed pages 1, 3–4, and 7
 * of": a page view's pages (ascending) as runs. */
function viewedPages(pages: number[]): string {
  if (pages.length === 1) return m.mcp_activity_viewed_page({ page: pages[0] });
  const runs: string[] = [];
  let first = pages[0];
  pages.forEach((page, i) => {
    if (pages[i + 1] === page + 1) return;
    runs.push(
      first === page
        ? String(page)
        : m.mcp_activity_page_range({ first, last: page })
    );
    first = pages[i + 1];
  });
  return m.mcp_activity_viewed_pages_list({
    pages: new Intl.ListFormat(getLocale(), { type: 'conjunction' }).format(
      runs
    ),
  });
}

/** A settled write, by the operation its row names: the Go writes' (the
 * class tools' among them), the pipeline's create_material and
 * edit_document. */
const WRITES: Record<string, () => string> = {
  close_assignment: m.mcp_activity_closed,
  copy_bank_questions: m.mcp_activity_added_questions,
  copy_item: m.mcp_activity_copied,
  create_assignment: m.mcp_activity_created,
  create_material: m.mcp_activity_created,
  create_topic: m.mcp_activity_created,
  create_upload_link: m.mcp_activity_upload_link,
  create_workspace: m.mcp_activity_created,
  delete_topic: m.mcp_activity_deleted,
  edit_document: m.mcp_activity_edited,
  publish_assignment: m.mcp_activity_published,
  release_grades: m.mcp_activity_released_grades,
  reopen_assignment: m.mcp_activity_reopened,
  republish_assignment: m.mcp_activity_republished,
  restore: m.mcp_activity_restored,
  retry_processing: m.mcp_activity_retried,
  set_done: m.mcp_activity_marked_done,
  set_grade: m.mcp_activity_graded,
  set_marks: m.mcp_activity_marked_answers,
  set_not_done: m.mcp_activity_marked_not_done,
  trash: m.mcp_activity_trashed,
  update_assignment: m.mcp_activity_edited,
  update_item: m.mcp_activity_updated,
  update_topic: m.mcp_activity_edited,
  update_workspace: m.mcp_activity_edited,
  upload: m.mcp_activity_uploaded,
};

/** A write not settled, by its operation (the tool's name until it settles;
 * upload for an upload link's upload): `item` before the item the row aims
 * at, `none` alone for a row that aims at none (a create, or a pipeline write
 * that has not answered). */
type Unsettled = { item?: () => string; none?: () => string };

/** A write still running. */
const RUNNING: Record<string, Unsettled> = {
  copy_bank_questions: {
    item: m.mcp_activity_running_add_questions,
    none: m.mcp_activity_running_copy_questions,
  },
  copy_item: { item: m.mcp_activity_running_copy },
  create_note: { none: m.mcp_activity_running_create_note },
  create_upload_link: {
    item: m.mcp_activity_running_upload_link_for,
    none: m.mcp_activity_running_upload_link,
  },
  edit_document: {
    item: m.mcp_activity_running_edit,
    none: m.mcp_activity_running_edit_document,
  },
  restore_item: { item: m.mcp_activity_running_restore },
  retry_processing: { item: m.mcp_activity_running_retry },
  save_assignment: {
    item: m.mcp_activity_running_save,
    none: m.mcp_activity_running_create_assignment,
  },
  save_flashcards: {
    item: m.mcp_activity_running_save_flashcards_in,
    none: m.mcp_activity_running_save_flashcards,
  },
  save_questions: {
    item: m.mcp_activity_running_save_questions_in,
    none: m.mcp_activity_running_save_questions,
  },
  save_topic: {
    item: m.mcp_activity_running_save,
    none: m.mcp_activity_running_create_topic,
  },
  save_workspace: {
    item: m.mcp_activity_running_save,
    none: m.mcp_activity_running_create_workspace,
  },
  set_assignment_state: { item: m.mcp_activity_running_update },
  set_marks: {
    item: m.mcp_activity_running_mark_in,
    none: m.mcp_activity_running_mark,
  },
  trash_item: { item: m.mcp_activity_running_trash },
  update_item: { item: m.mcp_activity_running_update },
  upload: {
    item: m.mcp_activity_running_upload_for,
    none: m.mcp_activity_running_upload,
  },
};

/** A write whose outcome is unknown: it failed in a way that may have
 * changed something. */
const UNFINISHED: Record<string, Unsettled> = {
  copy_bank_questions: {
    item: m.mcp_activity_tried_add_questions,
    none: m.mcp_activity_tried_copy_questions,
  },
  copy_item: { item: m.mcp_activity_tried_copy },
  create_note: { none: m.mcp_activity_tried_create_note },
  create_upload_link: {
    item: m.mcp_activity_tried_upload_link_for,
    none: m.mcp_activity_tried_upload_link,
  },
  edit_document: {
    item: m.mcp_activity_tried_edit,
    none: m.mcp_activity_tried_edit_document,
  },
  restore_item: { item: m.mcp_activity_tried_restore },
  retry_processing: { item: m.mcp_activity_tried_retry },
  save_assignment: {
    item: m.mcp_activity_tried_save,
    none: m.mcp_activity_tried_create_assignment,
  },
  save_flashcards: {
    item: m.mcp_activity_tried_save_flashcards_in,
    none: m.mcp_activity_tried_save_flashcards,
  },
  save_questions: {
    item: m.mcp_activity_tried_save_questions_in,
    none: m.mcp_activity_tried_save_questions,
  },
  save_topic: {
    item: m.mcp_activity_tried_save,
    none: m.mcp_activity_tried_create_topic,
  },
  save_workspace: {
    item: m.mcp_activity_tried_save,
    none: m.mcp_activity_tried_create_workspace,
  },
  set_assignment_state: { item: m.mcp_activity_tried_update },
  set_marks: {
    item: m.mcp_activity_tried_mark_in,
    none: m.mcp_activity_tried_mark,
  },
  trash_item: { item: m.mcp_activity_tried_trash },
  update_item: { item: m.mcp_activity_tried_update },
  upload: {
    item: m.mcp_activity_tried_upload_for,
    none: m.mcp_activity_tried_upload,
  },
};

/** What a call did, before the item it names; a tool none of these know shows
 * by its own name. */
export function callAction(call: Call): string {
  if (call.kind === 'read') {
    // list_chats with a chat read that chat.
    if (call.itemKind === 'chat') return READS.fetch();
    if (call.itemKind === 'material' && STUDY_ITEM_READS[call.tool])
      return STUDY_ITEM_READS[call.tool]();
    // view_pages, or get_assignment reading a paper's pages.
    if (call.pages?.length) return viewedPages(call.pages);
    return READS[call.tool]?.() ?? call.tool;
  }
  const operation = call.operation ?? call.tool;
  if (call.outcome !== 'succeeded') {
    const phrases = (call.outcome === 'running' ? RUNNING : UNFINISHED)[
      operation
    ];
    return (call.itemKind ? phrases?.item : phrases?.none)?.() ?? operation;
  }
  // A link for a note's or quiz's media names that note or quiz.
  if (operation === 'create_upload_link' && call.itemKind)
    return m.mcp_activity_upload_link_for();
  return WRITES[operation]?.() ?? operation;
}

/** The item in place of its name once it is gone or out of the reader's
 * reach (another member's chat, an item hidden from them). */
const GONE: Record<ItemKind, () => string> = {
  asset: m.mcp_activity_gone_asset,
  assignment: m.mcp_activity_gone_assignment,
  chat: m.mcp_activity_gone_chat,
  file: m.mcp_activity_gone_file,
  material: m.mcp_activity_gone_material,
  topic: m.mcp_activity_gone_topic,
  workspace: m.mcp_activity_gone_workspace,
};

export const goneItem = (kind: ItemKind) => GONE[kind]();

const KINDS: Record<ItemKind, () => string> = {
  asset: m.mcp_kind_media,
  assignment: m.assignment_kind_assignment,
  chat: m.mcp_kind_chat,
  file: m.common_file,
  material: m.common_material,
  topic: m.mcp_kind_topic,
  workspace: m.mcp_kind_workspace,
};

/** Recent activity's line under a call: the item's kind (a material's own,
 * as the Files page names it; a graded quiz or an assignment, as the
 * Assignments page does) and its workspace, or that a write still runs or may
 * not have finished. */
export function callPlace(
  call: Pick<
    MCPWorkspaceCall,
    | 'assignmentKind'
    | 'itemKind'
    | 'materialKind'
    | 'outcome'
    | 'workspaceId'
    | 'workspaceName'
  >
): string {
  if (call.outcome === 'running') return m.mcp_activity_running();
  if (call.outcome === 'unknown') return m.mcp_activity_unknown();
  const place = call.workspaceId
    ? (call.workspaceName ?? m.mcp_activity_left_workspace())
    : m.mcp_activity_no_workspace();
  if (!call.itemKind) return place;
  const kind = call.materialKind
    ? materialKindLabel(call.materialKind)
    : call.assignmentKind
      ? kindLabel({ kind: call.assignmentKind })
      : KINDS[call.itemKind]();
  return m.mcp_activity_place({ kind, place });
}
