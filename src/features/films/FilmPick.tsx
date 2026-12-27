import { lazy, Suspense, useEffect, useRef } from 'react';
import { useLinkFilms, useMaterial } from '@/api/hooks';

const EmbedPickDialog = lazy(() =>
  import('@/features/notes/blocks/EmbedPickDialog').then((mod) => ({
    default: mod.EmbedPickDialog,
  }))
);

/** Pick a film the person manages, in any workspace or none, and link it into
 * the item, its quiz or set (Epo 2026-12-24). With no item (a bank's question)
 * it lists every film they can open, since saving copies the one picked (Epo
 * 2026-12-22). */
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
  const { mutateAsync: linkFilms } = useLinkFilms('always');
  // The item may have changed while the link was saved.
  const pick = useRef(onPick);
  useEffect(() => {
    pick.current = onPick;
  }, [onPick]);
  if (materialId && !item) return null;
  return (
    <Suspense fallback={null}>
      <EmbedPickDialog
        kind="film"
        onClose={onClose}
        onClosed={onClosed}
        onInsert={async (fileId) => {
          if (materialId) await linkFilms({ fileIds: [fileId], materialId });
          pick.current(fileId);
        }}
        workspaceId={item?.workspaceId}
      />
    </Suspense>
  );
}
