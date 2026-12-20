import { type ReactNode, useContext, useState } from 'react';
import { createPortal } from 'react-dom';
import { BlockToolbar } from '@/components/ui/BlockToolbar';
import { Card } from '@/components/ui/Card';
import { ConfirmDialog } from '@/components/ui/Dialog';
import { Icon } from '@/components/ui/Icon';
import { ToolbarButton } from '@/components/ui/ToolbarButton';
import { userToast } from '@/components/ui/userToast';
import type {
  ItemRoom,
  ItemRoomStatus,
} from '@/features/collaboration/itemRoom';
import { UndoButtons } from '@/features/collaboration/LiveItemControls';
import { useLendUndo } from '@/features/collaboration/undo';
import { FileActionsTarget } from '@/features/files/fileModeContext';
import type { FlashcardContent } from '@/features/materials/blocks';
import { ItemActionRow } from '@/features/materials/ItemActions';
import { m } from '@/i18n';
import { cn } from '@/lib/cn';
import { CardDialog } from './CardDialog';
import {
  CardGrid,
  CardTile,
  CompactAddTile,
  CompactCardGrid,
  CompactCardTile,
} from './CardView';
import { isBlank } from './content';
import { useDeckCard } from './deckCard';
import {
  addCard,
  addCardIssue,
  readCards,
  removeCard,
  useCards,
} from './liveSet';
import { NoteCardDeck } from './NoteCardDeck';

/** Edits a live flashcard set as a grid of card fronts (Epo 2026-10-10): adding, editing
 * and removing a card change the set at once for everyone in it; there is
 * no Save, Reset or Done. A card added and left blank goes away when its
 * dialog closes, as the old save left blank cards out. */
const scrollToCard = (node: HTMLLIElement | null) =>
  node?.scrollIntoView({ block: 'center' });

/** The editor's grid before its room synced: the same tiles, nothing to press. */
export function PaintedCards({
  action,
  cards,
  meta,
  openCardId,
  title,
}: {
  action?: ReactNode;
  /** The line and tags under the title (MaterialMeta). */
  meta?: ReactNode;
  cards: FlashcardContent[];
  openCardId?: string;
  title: string;
}) {
  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-col">
        {action && <ItemActionRow className="mb-2">{action}</ItemActionRow>}
        <h1 className="t-large-card-title min-w-0">{title}</h1>
        {meta}
      </div>
      <CardGrid>
        {cards.map((card, index) => (
          <CardTile
            card={card}
            face="front"
            key={card.id}
            n={index + 1}
            ref={card.id === openCardId ? scrollToCard : undefined}
          />
        ))}
      </CardGrid>
    </div>
  );
}

export function FlashcardsEditor({
  room,
  status,
  setId,
  title,
  action,
  meta,
  onEmpty,
  openCardId,
  showTitle = true,
  showUndo = true,
  compact = false,
}: {
  room: ItemRoom;
  status: ItemRoomStatus;
  setId: string;
  title: string;
  /** The quiet row above the title. */
  action?: ReactNode;
  /** The line and tags under the title (MaterialMeta). */
  meta?: ReactNode;
  /** Inside a note: removing the last card removes the embed block. A set
   * of its own keeps at least one card. */
  onEmpty?: () => void;
  /** A card to scroll to at once (a link to it). */
  openCardId?: string;
  /** Off where the page header already names the set. */
  showTitle?: boolean;
  /** Off inside a note (the card dialog carries them). */
  showUndo?: boolean;
  /** An embedded editor inside a note or a canvas dialog. */
  compact?: boolean;
}) {
  const { doc, history: undo } = room;
  useLendUndo(undo);
  const cards = useCards(doc);
  // On a set's own page Undo and Redo sit in the header beside View, where
  // the mock places them; inside a note the card dialog carries them.
  const headerActions = useContext(FileActionsTarget);
  const [editing, setEditing] = useState<{ id: string; added: boolean } | null>(
    null
  );
  // A note's deck keeps its card while its embed is off screen.
  const deck = compact && !!onEmpty;
  const [shown, setShown] = useDeckCard(setId, deck, cards[0]?.id);
  // The card waiting on the remove confirmation (main 621c3dd0).
  const [removing, setRemoving] = useState<string | null>(null);

  function remove(id: string) {
    if (cards.length <= 1) {
      onEmpty?.();
      return;
    }
    if (id === shown) {
      const index = cards.findIndex((card) => card.id === id);
      setShown((cards[index + 1] ?? cards[index - 1])?.id);
    }
    removeCard(doc, id);
  }

  function close() {
    if (editing?.added) {
      const card = readCards(doc).find((c) => c.id === editing.id);
      if (card && isBlank(card)) removeCard(doc, editing.id);
      else if (card && deck) setShown(card.id);
    }
    setEditing(null);
  }

  // A card past the set's cap, read now, is not added and says so.
  const add = () => {
    const issue = addCardIssue(doc);
    if (issue) userToast({ title: issue, variant: 'error' });
    else setEditing({ added: true, id: addCard(doc) });
  };
  // A card's Edit and Remove, shown on hover.
  const toolbar = (id: string) => (
    <BlockToolbar className="opacity-0 pointer-coarse:opacity-100 transition-opacity group-hover/tile:opacity-100 has-focus-visible:opacity-100">
      <ToolbarButton
        label={m.action_edit()}
        onClick={() => setEditing({ added: false, id })}
        tooltipSide="top"
      >
        <Icon name="pencil" />
      </ToolbarButton>
      <ToolbarButton
        disabled={cards.length <= 1 && !onEmpty}
        label={m.editor_remove_card()}
        onClick={() => setRemoving(id)}
        tooltipSide="top"
        variant="danger-light"
      >
        <Icon name="trash" />
      </ToolbarButton>
    </BlockToolbar>
  );
  const addTile = (
    <li className="flex">
      <Card
        border="dashed"
        className="min-h-24 flex-1 cursor-pointer items-center justify-center frosted:bg-(--frost-fill) focus-visible:border-0 focus-visible:ring-2 focus-visible:ring-action focus-visible:transition-none sm:min-h-52"
        interactive
        onClick={add}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') add();
        }}
        radius="card-lg"
        role="button"
        tabIndex={0}
      >
        <span className="flex flex-col items-center gap-2 text-fg-muted">
          <Icon name="plus" size={24} />
          <span className="t-meta text-fg-muted">
            {m.flashcards_add_card()}
          </span>
        </span>
      </Card>
    </li>
  );

  return (
    <div className="flex flex-col gap-6">
      {showUndo &&
        headerActions &&
        createPortal(<UndoButtons header manager={undo} />, headerActions)}
      {(showTitle || action || (showUndo && !headerActions)) && (
        // Lined up with the set's View grid, so Study holds still across
        // modes: Practice in the quiet row above the title (board
        // Flashcards, Epo 2026-12-08).
        <div className="flex flex-col">
          {action && <ItemActionRow className="mb-2">{action}</ItemActionRow>}
          {(showTitle || (showUndo && !headerActions)) && (
            <div
              className={cn(
                'items-center gap-2',
                // With only Undo and Redo in it, phones have nothing to show.
                showTitle ? 'flex' : 'hidden sm:flex'
              )}
            >
              {showTitle && (
                <h1 className="t-large-card-title min-w-0 flex-1">{title}</h1>
              )}
              {showUndo && !headerActions && (
                <div className="ml-auto">
                  <UndoButtons manager={undo} />
                </div>
              )}
            </div>
          )}
          {showTitle && meta}
        </div>
      )}
      {/* Only the note owns its block (onEmpty). Canvas dialogs keep the small tiles. */}
      {deck ? (
        <NoteCardDeck
          cards={cards}
          onAdd={add}
          onEdit={(id) => setEditing({ added: false, id })}
          onSelect={setShown}
          selectedId={shown}
        />
      ) : compact ? (
        <CompactCardGrid>
          {cards.map((card) => (
            <CompactCardTile
              card={card}
              key={card.id}
              label={m.flashcards_edit_card()}
              onOpen={() => setEditing({ added: false, id: card.id })}
            />
          ))}
          <CompactAddTile label={m.flashcards_add_card()} onAdd={add} />
        </CompactCardGrid>
      ) : (
        <CardGrid>
          {cards.map((card, index) => (
            <CardTile
              aside={toolbar(card.id)}
              card={card}
              face="front"
              key={card.id}
              label={m.flashcards_edit_card()}
              n={index + 1}
              onOpen={() => setEditing({ added: false, id: card.id })}
              ref={card.id === openCardId ? scrollToCard : undefined}
            />
          ))}
          {addTile}
        </CardGrid>
      )}

      {editing && (
        <CardDialog
          cardId={editing.id}
          doc={doc}
          onClose={close}
          onRemove={
            cards.length > 1 || onEmpty
              ? () => setRemoving(editing.id)
              : undefined
          }
          setId={setId}
          setTitle={title}
          status={status}
          undo={undo}
        />
      )}
      <ConfirmDialog
        body={m.editor_remove_card_confirm_body()}
        confirmLabel={m.action_remove()}
        onClose={() => setRemoving(null)}
        onConfirm={() => {
          if (!removing) return;
          if (editing?.id === removing) setEditing(null);
          remove(removing);
        }}
        open={removing !== null}
        title={m.editor_remove_card_confirm_title()}
      />
    </div>
  );
}
