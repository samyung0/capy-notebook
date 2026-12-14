import { lazy, Suspense, useMemo, useState } from 'react';
import type { Material } from '@/api/types';
import { defaultCover, shownCover } from '@/lib/coverArt';
import { ItemBanner } from './ItemActions';

// Loaded on the first press, off the page's paint.
const ItemDetailsDialog = lazy(() =>
  import('./ItemDetailsDialog').then((module) => ({
    default: module.ItemDetailsDialog,
  }))
);

/** A note's, quiz's or set's cover as its page's banner;
 * its editors change it from there in Edit details (Epo 2026-12-08). */
export function MaterialBanner({
  className,
  material,
}: {
  className?: string;
  material: Material;
}) {
  const [editing, setEditing] = useState(false);
  const cover = useMemo(
    () => shownCover(material.cover) ?? defaultCover(material.id),
    [material.cover, material.id]
  );
  return (
    <>
      <ItemBanner
        className={className}
        cover={cover}
        label={material.title}
        onChange={
          material.capabilities.canEdit ? () => setEditing(true) : undefined
        }
        ownerId={material.id}
      />
      {editing && (
        <Suspense fallback={null}>
          <ItemDetailsDialog
            material={material}
            onClose={() => setEditing(false)}
          />
        </Suspense>
      )}
    </>
  );
}
