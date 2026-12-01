import type { MCPConnection } from '@/api/types';
import { relativeTime } from '@/features/materials/MaterialListCard';
import {
  dayMonth,
  timeLabel,
} from '@/features/study/assignments/assignmentText';
import { m } from '@/i18n';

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
  return `${dayMonth(iso)}, ${timeLabel(iso)}`;
}

/** The verbs the Agent activity mock gives its read tools; any other tool
 * shows by its own name. */
const CALL_ACTIONS: Record<string, () => string> = {
  download_file: m.mcp_activity_downloaded,
  fetch: m.mcp_activity_read,
  view_pages: m.mcp_activity_viewed_pages,
};

export const callAction = (tool: string) => CALL_ACTIONS[tool]?.() ?? tool;
