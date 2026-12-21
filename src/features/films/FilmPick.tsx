import { lazy, Suspense } from 'react';
import { useMaterial } from '@/api/hooks';

const EmbedPickDialog = lazy(() =>
  import('@/features/notes/blocks/EmbedPickDialog').then((mod) => ({
    default: mod.EmbedPickDialog,
  }))
);

/** Pick a film in the item's workspace, or a personal film for a standalone item. */
export function FilmPick({
  materialId,
  onClose,
  onClosed = () => {},
  onPick,
}: {
  materialId: string;
  onClose: () => void;
  onClosed?: () => void;
  onPick: (fileId: string) => void;
}) {
  const { data: item } = useMaterial(materialId);
  if (!item) return null;
  return (
    <Suspense fallback={null}>
      <EmbedPickDialog
        kind="film"
        onClose={onClose}
        onClosed={onClosed}
        onInsert={onPick}
        workspaceId={item.workspaceId}
      />
    </Suspense>
  );
}
