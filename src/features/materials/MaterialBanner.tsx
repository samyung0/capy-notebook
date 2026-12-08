import { useState } from 'react';
import type { Material } from '@/api/types';
import { MaterialCoverDialog } from '@/features/explore/ItemCoverDialog';
import { ItemBanner } from './ItemActions';

/** A quiz's or flashcard set's cover as its page's banner, where it has one;
 * its editors change it from there (the same picker as ⋮'s Change cover). */
export function MaterialBanner({
  className,
  material,
}: {
  className?: string;
  material: Material;
}) {
  const [changing, setChanging] = useState(false);
  const kind =
    material.kind === 'quiz' || material.kind === 'flashcards'
      ? material.kind
      : null;
  if (!(kind && material.cover)) return null;
  return (
    <>
      <ItemBanner
        className={className}
        cover={material.cover}
        label={material.title}
        onChange={
          material.capabilities.canEdit ? () => setChanging(true) : undefined
        }
        ownerId={material.id}
      />
      {changing && (
        <MaterialCoverDialog
          item={{ id: material.id, kind, title: material.title }}
          onClose={() => setChanging(false)}
        />
      )}
    </>
  );
}
