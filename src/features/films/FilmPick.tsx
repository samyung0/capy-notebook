import { lazy, Suspense } from 'react';
import { useMaterial } from '@/api/hooks';

const EmbedPickDialog = lazy(() =>
  import('@/features/notes/blocks/EmbedPickDialog').then((mod) => ({
    default: mod.EmbedPickDialog,
  }))
);

/** Pick a film in the item's workspace, or a personal film for a standalone
 * item. With no item (a bank's question) it lists every film the person can
 * open, since saving copies the one picked (Epo 2026-12-22). */
export function FilmPick({
  materialId,
  onClose,
  onClosed = () => {},
  onPick,
}: {
  materialId?: string;
  onClose: () => void;
  onClosed?: () => void;
  onPick: (fileId: string) => void;
}) {
  const { data: item } = useMaterial(materialId ?? null);
  if (materialId && !item) return null;
  return (
    <Suspense fallback={null}>
      <EmbedPickDialog
        kind="film"
        onClose={onClose}
        onClosed={onClosed}
        onInsert={onPick}
        workspaceId={item?.workspaceId}
      />
    </Suspense>
  );
}
