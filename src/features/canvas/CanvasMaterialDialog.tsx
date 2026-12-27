import { useQuery, useQueryClient } from '@tanstack/react-query';
import { lazy, Suspense } from 'react';
import { qk } from '@/api/client';
import { materialQuery, quizQuery } from '@/api/hooks';
import { SimpleDialog } from '@/components/ui/Dialog';
import {
  isAccessRefused,
  useAccessLostNotice,
} from '@/features/collaboration/accessLostNotice';
import { ItemFilms } from '@/features/films/ItemFilms';
import { EmbedLoading } from '@/features/materials/embeds/EmbedView';
import type { StudyCardKind } from './materialCardHosts';

const AppEmbedEdit = lazy(() =>
  import('@/features/materials/embeds/AppEmbed').then((mod) => ({
    default: mod.AppEmbedEdit,
  }))
);

/** The quiz or set a canvas's dialog edits, as the page already holds it. */
export type DialogMaterial = {
  id: string;
  kind: StudyCardKind;
  title: string;
};

/** A quiz's or set's editor in a dialog, for the account's Canvas page, which has
 * no workspace page to open one in (Epo 2026-11-13, "for edit i think we can show
 * like a dialog"): the editor a note's embed has, each question opening the
 * question dialog. The page says which kind it is and its title, from its list
 * or from what New just made, so the editor's own reads start as the dialog
 * opens. Its saves go through the live rooms, so closing reads the material
 * again for the cards that show it. */
export function CanvasMaterialDialog({
  material,
  onClose,
}: {
  material: DialogMaterial | null;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const close = () => {
    if (material) {
      void qc.invalidateQueries({ queryKey: qk.quiz(material.id) });
      void qc.invalidateQueries({ queryKey: qk.material(material.id) });
    }
    onClose();
  };
  return (
    <SimpleDialog onClose={close} open={!!material} title={material?.title}>
      {material && <AccessLostNotice material={material} />}
      {material && (
        <Suspense fallback={<EmbedLoading />}>
          {/* As the item's own page: with no onEmpty a quiz may lose its last
              question, a set keeps its last card. */}
          <ItemFilms materialId={material.id}>
            <AppEmbedEdit materialId={material.id} refKind={material.kind} />
          </ItemFilms>
        </Suspense>
      )}
    </SimpleDialog>
  );
}

/** Kicked from the quiz or set the dialog edits (Epo 2026-11-20): it worked
 * in the dialog (its room synced, or the editor's read answered), then the
 * editor's read refused this person access (`AppEmbedEdit`'s gate, read again
 * by the room's refusal). The editor says it is unavailable; the toast says
 * they lost access and the lists read again. Reads nothing itself. */
function AccessLostNotice({ material }: { material: DialogMaterial }) {
  const quiz = material.kind === 'quiz';
  const { error: quizError } = useQuery({
    ...quizQuery(material.id),
    enabled: false,
  });
  const { error: setError } = useQuery({
    ...materialQuery(material.id),
    enabled: false,
  });
  useAccessLostNotice(false, material.id, {
    read: quiz ? qk.quiz(material.id) : qk.material(material.id),
    refused: isAccessRefused(quiz ? quizError : setError),
    workspaceId: null,
  });
  return null;
}
