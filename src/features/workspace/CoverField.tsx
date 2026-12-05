import { useEffect, useRef, useState } from 'react';
import { uploadCoverImage } from '@/api/covers';
import type { CoverConfig } from '@/api/types';
import { Button } from '@/components/ui/Button';
import { CoverArt, useCoverPaint } from '@/components/ui/CoverArt';
import {
  WorkspaceCardFace,
  type WorkspaceCardFields,
} from '@/components/ui/WorkspaceCard';
import { m } from '@/i18n';
import { coverPaint, localImage, shownCover } from '@/lib/coverArt';
import { CoverPicker } from './CoverPicker';

/**
 * A workspace card's cover in settings: the cover with Change cover, or
 * Choose cover alone. Both rows are h-14, so picking or removing one moves
 * nothing below it. A saved workspace (`workspaceId`) may also take an
 * uploaded image, which uploads at Use cover and saves with the form; until
 * then its strip and the picker show the picked image's local link, which
 * this field keeps until another cover replaces it or the form closes.
 */
export function CoverField({
  value,
  onChange,
  ownerId,
  card,
  disabled,
  workspaceId,
}: {
  value: CoverConfig | null;
  onChange: (next: CoverConfig | null) => void;
  ownerId: string;
  card: WorkspaceCardFields;
  disabled?: boolean;
  workspaceId?: string;
}) {
  const [open, setOpen] = useState(false);
  const owned = useRef<string | undefined>(undefined);
  useEffect(
    () => () => {
      if (owned.current) URL.revokeObjectURL(owned.current);
    },
    []
  );
  const change = (next: CoverConfig | null) => {
    const link = localImage(next);
    if (owned.current && owned.current !== link)
      URL.revokeObjectURL(owned.current);
    owned.current = link;
    onChange(next);
  };
  return (
    <div className="flex h-14 items-center gap-4">
      {value && <CoverStrip cover={value} name={card.name} ownerId={ownerId} />}
      <Button
        disabled={disabled}
        onClick={() => setOpen(true)}
        size={value ? 'sm' : 'md'}
        type="button"
        variant="outline"
      >
        {value ? m.cover_change() : m.cover_choose()}
      </Button>
      {open && (
        <CoverPicker
          name={card.name}
          onChange={change}
          onOpenChange={setOpen}
          open
          ownerId={ownerId}
          preview={(cover) => {
            const shown = shownCover(cover);
            return (
              <WorkspaceCardFace
                paint={shown ? coverPaint(ownerId, card.name, shown) : null}
                workspace={card}
              />
            );
          }}
          upload={
            workspaceId
              ? (file) =>
                  uploadCoverImage({ id: workspaceId, kind: 'workspace' }, file)
              : undefined
          }
          value={value}
        />
      )}
    </div>
  );
}

function CoverStrip({
  cover,
  name,
  ownerId,
}: {
  cover: CoverConfig;
  name: string;
  ownerId: string;
}) {
  const paint = useCoverPaint(ownerId, name, cover);
  return (
    <span className="relative h-full min-w-0 flex-1 overflow-hidden rounded-button">
      <CoverArt paint={{ ...paint, shade: false }} />
    </span>
  );
}
