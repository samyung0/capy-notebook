import { useEffect } from 'react';
import { uploadCoverImage } from '@/api/covers';
import { useFlashcardSet, useQuiz, useSetMaterialCover } from '@/api/hooks';
import { useUpdateItemBank } from '@/api/itemBanks';
import type { CoverConfig, ItemBank } from '@/api/types';
import { bankName, questionCount } from '@/features/itemBanks/bankText';
import { cardCountLabel } from '@/features/materials/countLabels';
import { CoverPicker } from '@/features/workspace/CoverPicker';
import { coverPatch, revokeLocalImage } from '@/lib/coverArt';
import { ExploreCardFace, type ExploreFace, kindLine } from './ExploreCard';

/** The picker's card: Explore's, at the mock's 267px. */
function facePreview(face: Omit<ExploreFace, 'cover'>) {
  return (cover: CoverConfig | null) => (
    <div className="@container w-[267px] max-w-full">
      <ExploreCardFace face={{ ...face, ...(cover ? { cover } : {}) }} />
    </div>
  );
}

export function BankCoverDialog({
  bank,
  onClose,
}: {
  bank: ItemBank;
  onClose: () => void;
}) {
  const { mutateAsync: update } = useUpdateItemBank();
  // Explore's name: a default bank is its owner's, not My bank.
  const name = bankName({ ...bank, role: undefined });
  return (
    <CoverPicker
      name={name}
      onChange={async (cover) => {
        await update({ id: bank.id, ...coverPatch(cover) });
        revokeLocalImage(cover);
      }}
      onOpenChange={(open) => !open && onClose()}
      open
      ownerId={bank.id}
      preview={facePreview({
        author: bank.owner,
        id: bank.id,
        kind: 'bank',
        line: kindLine('bank', questionCount(bank.count)),
        name,
      })}
      upload={(file) => uploadCoverImage({ id: bank.id, kind: 'bank' }, file)}
      value={bank.cover ?? null}
    />
  );
}

export function MaterialCoverDialog({
  item,
  onClose,
}: {
  item: {
    id: string;
    kind: 'quiz' | 'flashcards';
    title: string;
  };
  onClose: () => void;
}) {
  const quiz = item.kind === 'quiz';
  const { data: quizData, isError: quizFailed } = useQuiz(quiz ? item.id : '', {
    errorBoundary: false,
  });
  const { data: setData, isError: setFailed } = useFlashcardSet(
    quiz ? '' : item.id,
    { errorBoundary: false }
  );
  const { mutateAsync: setCover } = useSetMaterialCover();
  // A failed read opens nothing, so Change cover asks again.
  const failed = quizFailed || setFailed;
  useEffect(() => {
    if (failed) onClose();
  }, [failed, onClose]);
  const read = quiz ? quizData : setData;
  if (!read?.author) return null;
  const count = quizData
    ? questionCount(quizData.questions.length)
    : cardCountLabel(setData!.cardCount);
  return (
    <CoverPicker
      name={item.title}
      onChange={async (cover) => {
        await setCover({ cover, id: item.id, kind: item.kind });
        revokeLocalImage(cover);
      }}
      onOpenChange={(open) => !open && onClose()}
      open
      ownerId={item.id}
      preview={facePreview({
        author: read.author,
        id: item.id,
        kind: item.kind,
        line: kindLine(item.kind, count),
        name: item.title,
      })}
      upload={(file) =>
        uploadCoverImage({ id: item.id, kind: item.kind }, file)
      }
      value={read.cover ?? null}
    />
  );
}
