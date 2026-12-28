import type { Awareness } from 'y-protocols/awareness';
import type * as Y from 'yjs';
import { USE_MSW } from '@/api/auth';
import type { SourceSession } from '@/api/types';
import type { PresenceConnection } from '@/features/collaboration/presence';
import {
  type HeldEdits,
  RoomProvider,
} from '@/features/collaboration/roomProvider';
import { CollabSocket } from '@/features/collaboration/socket';

/** Options for a source room's Y.Doc. An Office document skips Yjs's
 * after-transaction formatting cleanup (patches/yjs@13.6.31.patch), which
 * would delete redundant format markers in a local transaction sent to the
 * room: yrs keeps them in Office editors and rooms. Text keeps the cleanup. */
export function sourceDocOptions(format: SourceSession['format']) {
  return format === 'text' ? {} : { meta: { formattingCleanup: false } };
}

/** The slice of the room provider that source editing drives. Under MSW an
 * in-page provider registered by the mocks stands in for the sidecar. */
export interface SourceProvider {
  /** The room's awareness: an Office editor's cursor (`officeCursors.ts`). */
  awareness: Awareness;
  connect(): unknown;
  destroy(): void;
  disconnect(): void;
  /** Updates sent that the server has not yet acknowledged as applied. */
  hasUnsyncedChanges: boolean;
  isAuthenticated: boolean;
  /** Synced since it last joined; false while it joins again. */
  isSynced: boolean;
  sendStateless(payload: string): void;
  /** The shared socket: still 'connected' when the server closed only this room. */
  socketStatus?: string;
  /** A DOCX session's id for its editor's layout worker (Q219). */
  workerClientId?: number;
}

export interface SourceProviderConfig {
  /** What a JOIN waits for first (`RoomProvider`, Q327). */
  beforeJoin?: () => Promise<void> | undefined;
  document: Y.Doc;
  name: string;
  onAuthenticationFailed?: (event: { reason: string }) => void;
  /** The room closed; on an open socket the server closed only this room. */
  onClose?: (event: { code: number; reason: string }) => void;
  onDisconnect?: () => void;
  /** A room update as it arrived (`RoomProvider`, Q549). */
  onFrame?: (update: Uint8Array) => void;
  /** A group dropped as late holds the edits until its Retry
   * (`RoomProvider`). */
  onHeld?: (held: HeldEdits | null) => void;
  /** The room's other editors (`RoomProvider`). */
  onPresence?: (connections: PresenceConnection[]) => void;
  /** The room's answer waits on the user's open budget (`RoomProvider`). */
  onSlowed?: (slowed: boolean) => void;
  onStateless?: (event: { payload: string }) => void;
  onSynced?: (event: { state: boolean }) => void;
  onUnsyncedChanges?: (event: { number: number }) => void;
  /** A room token; `previous` asks for its client ids again (Q236). */
  token: (previous?: string) => Promise<string>;
  /** Stored drafts not yet covered by a receipt (`RoomProvider`). */
  unsent?: () => boolean;
  url: string;
}

let mockFactory: ((config: SourceProviderConfig) => SourceProvider) | null =
  null;

export function registerMockSourceProvider(
  factory: (config: SourceProviderConfig) => SourceProvider
) {
  mockFactory = factory;
}

/** The collaboration service's refusal while the room is locked for a
 * publication (collaboration-rs/crates/sources/src/handoff.rs). */
export const SOURCE_PUBLISHING_REASON = 'source-publishing';
/** The refusal while Office editing is paused for maintenance. */
export const OFFICE_EDITING_PAUSED_REASON = 'office-editing-paused';
const PUBLISHING_RETRY_MS = 3000;

/** Connects the tab's collaboration socket for a room about to open on it;
 * under MSW the mock provider has no socket. Quiet: an editor's open in View
 * starts it too, and no room may follow. */
export function warmSourceSocket(url: string) {
  if (!USE_MSW) CollabSocket.warm(url, { quiet: true });
}

/** Under MSW the mock is the only allowed provider: a real socket would
 * point at `mock://collaboration` and fail for an unrelated reason. */
export function createSourceProvider(
  config: SourceProviderConfig
): SourceProvider {
  if (USE_MSW) {
    if (!mockFactory) throw new Error('Mock source provider is not registered');
    return mockFactory(config);
  }
  // A publication locks the room until the new epoch exists. The first
  // refusal reconnects after a short delay without reaching the session;
  // a refusal before authenticating again does.
  let retry: ReturnType<typeof setTimeout> | undefined;
  let retried = false;
  const provider: RoomProvider = new RoomProvider({
    ...config,
    onAuthenticated: () => {
      retried = false;
    },
    onAuthenticationFailed: (event) => {
      if (event.reason !== SOURCE_PUBLISHING_REASON || retried) {
        config.onAuthenticationFailed?.(event);
        return;
      }
      retried = true;
      provider.disconnect();
      retry = setTimeout(() => provider.connect(), PUBLISHING_RETRY_MS);
    },
    onDestroy: () => clearTimeout(retry),
  });
  provider.connect();
  // The provider itself, not a wrapper: it is the origin of the remote
  // updates it applies, which the session tells from local edits by identity.
  return provider;
}
