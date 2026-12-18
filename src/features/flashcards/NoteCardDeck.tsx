import { useId } from 'react';
import { Button } from '@/components/ui/Button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/DropdownMenu';
import { Icon } from '@/components/ui/Icon';
import { IconButton } from '@/components/ui/IconButton';
import type { FlashcardContent } from '@/features/materials/blocks';
import { m } from '@/i18n';
import { CardFigure } from './CardFigure';
import { CardImage, CardModel } from './CardView';

/** A note shows one card front at a time. The picker mounts its list only
 * while open, and selecting by id keeps the same card through peer edits. */
export function NoteCardDeck({
  cards,
  selectedId,
  onSelect,
  onEdit,
  onAdd,
}: {
  cards: FlashcardContent[];
  selectedId: string | undefined;
  onSelect: (id: string) => void;
  onEdit: (id: string) => void;
  onAdd: () => void;
}) {
  const description = useId();
  const index = Math.max(
    0,
    cards.findIndex((card) => card.id === selectedId)
  );
  const card = cards[index];
  const position = m.flashcards_card_of_total({
    position: index + 1,
    total: cards.length,
  });
  return (
    <div
      aria-label={m.generate_flashcards()}
      className="@container overflow-hidden rounded-card border border-line bg-surface frosted:bg-(--frost-fill)"
      role="group"
    >
      <div className="flex items-center gap-0.5 px-1.5 py-1">
        {card && (
          <>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  className="gap-1.5 px-2 font-medium text-fg-secondary"
                  size="sm"
                  type="button"
                  variant="ghost-hover"
                >
                  <Icon name="flashcards" size={16} />
                  <span aria-live="polite" className="truncate">
                    {position}
                  </span>
                  <Icon name="chevronDown" size={14} />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent
                align="start"
                className="max-h-[min(18rem,var(--radix-dropdown-menu-content-available-height))] w-64 overflow-y-auto"
              >
                <CardChoices
                  cards={cards}
                  current={card.id}
                  onSelect={onSelect}
                />
              </DropdownMenuContent>
            </DropdownMenu>
            <IconButton
              className="size-8 shrink-0 p-1.5"
              disabled={index === 0}
              icon="navigationBack"
              label={m.action_previous()}
              onClick={() => onSelect(cards[index - 1].id)}
              size="sm"
              type="button"
              variant="ghost-hover"
            />
            <IconButton
              className="size-8 shrink-0 p-1.5"
              disabled={index === cards.length - 1}
              icon="navigationForward"
              label={m.action_next()}
              onClick={() => onSelect(cards[index + 1].id)}
              size="sm"
              type="button"
              variant="ghost-hover"
            />
          </>
        )}
        <Button
          aria-label={m.flashcards_add_card()}
          className="ml-auto shrink-0 gap-1 px-2 font-medium text-fg-secondary"
          iconLeft="plus"
          onClick={onAdd}
          size="sm"
          type="button"
          variant="ghost-hover"
        >
          <span className="@min-[22rem]:inline hidden">
            {m.flashcards_add_card()}
          </span>
        </Button>
      </div>
      {card && (
        <button
          aria-describedby={description}
          aria-label={m.flashcards_edit_card()}
          className="relative flex min-h-12 w-full cursor-pointer items-center border-divider border-t px-4 py-3.5 text-center hover:bg-surface-hover-bg focus-visible:outline-2 focus-visible:outline-action focus-visible:-outline-offset-2"
          data-content-surface="flashcards"
          onClick={() => onEdit(card.id)}
          type="button"
        >
          <span
            className="flex min-w-0 flex-1 flex-col gap-2 break-words"
            id={description}
          >
            {(card.front.trim() || (!card.image && !card.frontFigure)) && (
              <span className="line-clamp-2 px-7 font-content-strong text-base leading-snug">
                {card.front.trim() || m.flashcards_no_text()}
              </span>
            )}
            {card.image && (
              <CardImage
                assetId={card.image.assetId}
                className="max-h-36 w-full"
              />
            )}
          </span>
          <Icon
            className="absolute top-4 right-4 text-fg-muted"
            name="pencil"
            size={16}
          />
        </button>
      )}
      {card?.frontFigure && (
        <div className="px-4 pb-4">
          <CardFigure size="note" value={card.frontFigure} />
        </div>
      )}
      <CardModel assetId={card?.image?.assetId} />
    </div>
  );
}

function CardChoices({
  cards,
  current,
  onSelect,
}: {
  cards: FlashcardContent[];
  current: string;
  onSelect: (id: string) => void;
}) {
  return cards.map((card, index) => {
    const label =
      card.front.trim() ||
      (card.frontFigure
        ? m.flashcards_card_of_total({
            position: index + 1,
            total: cards.length,
          })
        : card.image
          ? m.editor_image()
          : m.flashcards_no_text());
    return (
      <DropdownMenuItem
        aria-current={card.id === current}
        key={card.id}
        onSelect={() => onSelect(card.id)}
        textValue={label}
      >
        <span className="min-w-4 text-fg-muted text-xs">{index + 1}</span>
        <span className="truncate">{label}</span>
        {card.id === current && (
          <Icon className="ml-auto text-action-accent" name="check" />
        )}
      </DropdownMenuItem>
    );
  });
}
