import { type ReactNode, useEffect, useState } from 'react';
import { useMe } from '@/api/hooks';
import { QueryPausedState } from '@/components/app/QueryPausedState';
import {
  isOutdatedBanner,
  recoveryBanner,
  SaveBanner,
} from '@/components/banners/SaveBanner';
import { Skeleton } from '@/components/ui/feedback';
import { CollaborationHold } from '@/features/collaboration/CollaborationHold';
import type { RoomCopy } from '@/features/collaboration/deviceCopy';
import {
  itemEditingStopped,
  useItemRoom,
  useReportReadOnly,
} from '@/features/collaboration/itemRoom';
import { itemSaveState } from '@/features/collaboration/LiveItemControls';
import type { InNote } from '@/features/collaboration/noteSeat';
import {
  type PresenceConnection,
  useReportPresence,
} from '@/features/collaboration/presence';
import { downloadRecovery } from '@/features/collaboration/recoveryDownload';
import { SlowedOpenLine } from '@/features/collaboration/SlowedOpen';
import type { FlashcardContent } from '@/features/materials/blocks';
import type { ReadOnlyCode } from '@/features/notes/collaborationEvents';
import type { NoteEditorStatus } from '@/features/notes/editorMode';
import { m } from '@/i18n';
import { FlashcardGrid } from './FlashcardGrid';
import { FlashcardsEditor, PaintedCards } from './FlashcardsEditor';
import { useCards } from './liveSet';

/** A set's live editor: joins its room and edits the document once synced.
 * A read-only room (a frozen account, an owner at its limit) shows the grid
 * to read; the room state goes to the header's save status like a note's.
 * Unsent edits stay on this device: offline, a banner says so; refused or
 * left behind by a room that moved on, they show read-only to copy until
 * Reload (Epo 2026-10-04). */
export function LiveFlashcards({
  setId,
  title,
  action,
  meta,
  copy,
  onEmpty,
  onPresenceChange,
  onReadOnly,
  onStatusChange,
  openCardId,
  showTitle,
  showUndo,
  stored,
  compact,
  enabled = true,
  inside,
  wake,
}: InNote & {
  /** A page's device copy its room starts from. */
  copy?: RoomCopy;
  /** The cards as a page's read holds them, painted until the room syncs. */
  stored?: FlashcardContent[];
  setId: string;
  title: string;
  /** Sits right of the title. */
  action?: ReactNode;
  /** The line and tags under the title (MaterialMeta). */
  meta?: ReactNode;
  onEmpty?: () => void;
  /** A page's editor turned read-only (`access_lost`: its room refused this
   * person, and it stays mounted). */
  onReadOnly?: (code?: ReadOnlyCode) => void;
  /** The room's other editors, for the header's avatar group. */
  onPresenceChange?: (connections: PresenceConnection[] | null) => void;
  onStatusChange?: (status: NoteEditorStatus | null) => void;
  /** A card to scroll to, e.g. from a review summary. */
  openCardId?: string;
  showTitle?: boolean;
  showUndo?: boolean;
  /** Small front-only cards in the editor, as a note's block shows them. */
  compact?: boolean;
  /** Joined only while wanted (a note's embed while on screen). */
  enabled?: boolean;
}) {
  // Edits the server has not acknowledged keep the room joined (offline,
  // or an embed that just scrolled away).
  const [held, setHeld] = useState(false);
  const { data: me } = useMe();
  const actorId = me?.id ?? null;
  const { room, snapshot } = useItemRoom(
    setId,
    'flashcards',
    (enabled || held) && !!actorId,
    {
      actorId,
      inside,
      keep: copy?.keep,
      // Its token and drafts are asked while the copy is read.
      ready: !copy || copy.seed !== undefined,
      seed: copy?.seed,
      wake,
    }
  );
  useEffect(() => {
    setHeld(
      snapshot.status === 'syncing' ||
        snapshot.status === 'offline' ||
        snapshot.status === 'busy'
    );
  }, [snapshot.status]);
  const cards = useCards(room?.doc);
  const recoveryDoc = snapshot.recovery?.doc ?? null;
  const recovered = useCards(recoveryDoc);
  useEffect(() => {
    const saveState = snapshot.recovery
      ? 'error'
      : itemSaveState(snapshot.status, snapshot.offline, snapshot.sending);
    onStatusChange?.(saveState ? { saveState, slowed: snapshot.slowed } : null);
  }, [
    snapshot.status,
    snapshot.recovery,
    snapshot.offline,
    snapshot.sending,
    snapshot.slowed,
    onStatusChange,
  ]);
  useEffect(() => () => onStatusChange?.(null), [onStatusChange]);
  useReportPresence(onPresenceChange, snapshot.presence);

  // Lowered after its room could write here: the page reads it under its
  // strip. One opened read-only shows no cue (D1).
  useReportReadOnly(snapshot, setId, onReadOnly);
  const refused = snapshot.status === 'unavailable';
  // A deleted set never reads as lost access (Q39): the page's read, which
  // its room asked for, says what shows.
  const lost = refused && !snapshot.deleted;
  useEffect(() => {
    if (lost) onReadOnly?.('access_lost');
  }, [lost, onReadOnly]);
  if (refused && !onReadOnly)
    return (
      <p className="t-meta text-fg-muted">{m.material_ref_unavailable()}</p>
    );
  if (room && snapshot.recovery)
    return (
      <div className="flex flex-col gap-4">
        <SaveBanner
          onDiscard={() => void room.reload()}
          onDownload={() =>
            void downloadRecovery(
              { kind: 'flashcards', name: title },
              recoveryDoc
            )
          }
          state={recoveryBanner(snapshot.recovery)}
        />
        <FlashcardGrid
          action={action}
          cards={recovered}
          meta={meta}
          title={showTitle ? title : ''}
        />
      </div>
    );
  // Painted until it syncs (Epo 2026-11-04): what the device copy holds, else
  // what the read holds, as the editor lays them out. Refused busy, a
  // writer's set edits on before it (`early`, todo-collab-memory.md).
  const editable = snapshot.synced || snapshot.early;
  if (stored && !(room && editable))
    return (
      <div className="flex flex-col gap-4">
        {isOutdatedBanner(snapshot.offline) && <SaveBanner state="outdated" />}
        <PaintedCards
          action={action}
          cards={cards.length ? cards : stored}
          meta={meta}
          openCardId={openCardId}
          title={title}
        />
      </div>
    );
  // Refused as outdated before it synced: nothing of the room to show.
  if (isOutdatedBanner(snapshot.offline) && !editable)
    return <SaveBanner state="outdated" />;
  // Opened offline (or the server failed): it joins once back.
  if (snapshot.status === 'offline' && !editable) return <QueryPausedState />;
  if (!(room && editable))
    return (
      <div className="flex flex-col gap-2">
        <Skeleton className="h-40 w-full rounded-card" />
        <SlowedOpenLine slowed={snapshot.slowed} />
      </div>
    );
  const grid = (
    <FlashcardGrid
      action={action}
      cards={cards}
      meta={meta}
      openCardId={openCardId}
      title={showTitle ? title : ''}
    />
  );
  return (
    <div className="flex flex-col gap-4">
      {snapshot.offline ? (
        <SaveBanner state={snapshot.offline} />
      ) : (
        snapshot.held && (
          <SaveBanner
            onDiscard={snapshot.held.discard}
            onRetry={snapshot.held.retry}
            retrying={snapshot.held.retrying}
            state="unsynced"
          />
        )
      )}
      {refused ||
      snapshot.access !== 'write' ||
      itemEditingStopped(snapshot) ? (
        grid
      ) : (
        <CollaborationHold>
          <FlashcardsEditor
            action={action}
            compact={compact}
            meta={meta}
            onEmpty={onEmpty}
            openCardId={openCardId}
            room={room}
            setId={setId}
            showTitle={showTitle}
            showUndo={showUndo}
            status={snapshot.status}
            title={title}
          />
        </CollaborationHold>
      )}
    </div>
  );
}
