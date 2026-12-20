import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import type * as Y from 'yjs';
import { uploadEditorAsset } from '@/api/editorAssets';
import { useMaterial } from '@/api/hooks';
import { Button } from '@/components/ui/Button';
import { SimpleDialog, useIsPhone } from '@/components/ui/Dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/DropdownMenu';
import { Icon } from '@/components/ui/Icon';
import { Input, InputError, InputTitle } from '@/components/ui/Input';
import { Tabs } from '@/components/ui/Tabs';
import { Textarea } from '@/components/ui/TextArea';
import type { ItemRoomStatus } from '@/features/collaboration/itemRoom';
import {
  LiveStatus,
  UndoButtons,
} from '@/features/collaboration/LiveItemControls';
import type { UndoTarget } from '@/features/collaboration/undo';
import { useBoundText } from '@/features/collaboration/yText';
import { m } from '@/i18n';
import { cn } from '@/lib/cn';
import { errorCopy } from '@/lib/errors';
import { IMAGE_ACCEPT } from '@/lib/fitImage';
import { textLength } from '@/lib/textLength';
import { CardFilm } from './CardFilm';
import { CardPreview } from './CardStack';
import { CardImage, CardModel } from './CardView';
import { type CardVisual, type Face, faceVisual, isFilm } from './content';
import {
  cardFace,
  MAX_BACK,
  MAX_FRONT,
  readCards,
  setCardVisual,
  useCards,
} from './liveSet';

const EmbedPickDialog = lazy(() =>
  import('@/features/notes/blocks/EmbedPickDialog').then((mod) => ({
    default: mod.EmbedPickDialog,
  }))
);

const FIELD: Record<Face, string> = { back: 'card-back', front: 'card-front' };

const visualId = (visual: CardVisual | undefined) =>
  visual && (isFilm(visual) ? visual.fileId : visual.assetId);

/** Edits one card of a live set: every field writes to the set as you type
 * and the picked image uploads at once (Epo 2026-10-10). No Save or Cancel:
 * the dialog closes with its X or Esc; Undo and Redo undo this user's own
 * edits to the set. Each face holds its text and at most one visual: a
 * picture, a chemical structure's picture or a Manim film (Epo 2026-12-18). */
export function CardDialog({
  doc,
  cardId,
  setId,
  setTitle,
  status,
  undo,
  onRemove,
  onClose,
}: {
  doc: Y.Doc;
  cardId: string;
  /** Uploads go through the set's editor-asset route. */
  setId: string;
  setTitle: string;
  status: ItemRoomStatus;
  undo: UndoTarget;
  onRemove?: () => void;
  onClose: () => void;
}) {
  const cards = useCards(doc);
  const index = cards.findIndex((card) => card.id === cardId);
  const card = cards[index];
  const front = useBoundText<HTMLInputElement>(cardFace(doc, cardId, 'front'));
  const back = useBoundText<HTMLTextAreaElement>(cardFace(doc, cardId, 'back'));
  const [preview, setPreview] = useState(false);
  // The face whose picture is uploading, and the face a film is picked for.
  const [picking, setPicking] = useState<Face | null>(null);
  const [filmFace, setFilmFace] = useState<Face | null>(null);
  const [imageError, setImageError] = useState<{
    face: Face;
    message: string;
  } | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const inputFace = useRef<Face>('front');
  // Closing the dialog cancels an image still waiting in the upload line.
  const pickAbort = useRef<AbortController | null>(null);
  useEffect(() => () => pickAbort.current?.abort(), []);

  function choose(face: Face) {
    inputFace.current = face;
    fileInput.current?.click();
  }

  async function pick(face: Face, file: File) {
    // What the face held: someone else's change meanwhile is kept.
    const held = visualId(card && faceVisual(card, face));
    setPicking(face);
    setImageError(null);
    pickAbort.current?.abort();
    const controller = new AbortController();
    pickAbort.current = controller;
    try {
      // Compressed by the upload itself.
      const { assetId } = await uploadEditorAsset(setId, file, 'image', {
        signal: controller.signal,
      });
      // Someone may have removed the card while the image uploaded.
      const now = readCards(doc).find((c) => c.id === cardId);
      if (now && visualId(faceVisual(now, face)) === held)
        setCardVisual(doc, cardId, face, { assetId });
    } catch (error) {
      if (!controller.signal.aborted)
        setImageError({
          face,
          message: errorCopy(error, m.question_ui_upload_failed()),
        });
    } finally {
      setPicking(null);
    }
  }

  const phone = useIsPhone();
  // Removed by someone else (or Undo of its insert): nothing left to edit.
  useEffect(() => {
    if (!card) onClose();
  }, [card, onClose]);
  if (!card) return null;
  const frontVisual = faceVisual(card, 'front');
  const backVisual = faceVisual(card, 'back');

  function addVisual(face: Face) {
    return (
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            disabled={picking !== null}
            iconLeft="plus"
            size="sm"
            type="button"
            variant="outline"
          >
            {m.flashcards_add_visual()}
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem onSelect={() => choose(face)}>
            <Icon name="image" />
            {m.editor_image()}
          </DropdownMenuItem>
          <DropdownMenuItem
            onSelect={async () => {
              const { importChemical } = await import(
                '@/features/chemistry/panel'
              );
              const result = await importChemical();
              if (result && fileInput.current) await pick(face, result.file);
            }}
          >
            <Icon name="image" />
            {m.chem_structure()}
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => setFilmFace(face)}>
            <Icon name="film" />
            {m.editor_manim_film()}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    );
  }

  /** A face's picture or film, with Replace and Remove under it. */
  function visualPanel(face: Face, visual: CardVisual) {
    const film = isFilm(visual);
    return (
      <div className="overflow-hidden rounded-input border border-line">
        {film ? (
          <div className="flex justify-center p-2">
            <CardFilm
              className="max-h-36 w-full sm:max-h-44"
              fileId={visual.fileId}
            />
          </div>
        ) : (
          <>
            <CardImage
              assetId={visual.assetId}
              className="max-h-36 w-full p-2 sm:max-h-44"
            />
            <CardModel assetId={visual.assetId} />
          </>
        )}
        <div className="flex flex-wrap items-center justify-end gap-1 border-divider border-t bg-page p-1">
          <Button
            disabled={picking !== null}
            iconLeft={film ? 'film' : 'upload'}
            onClick={() => (film ? setFilmFace(face) : choose(face))}
            size="sm"
            type="button"
            variant="ghost-hover"
          >
            {m.question_ui_replace()}
          </Button>
          <Button
            disabled={picking !== null}
            iconLeft="trash"
            onClick={() => setCardVisual(doc, cardId, face, null)}
            size="sm"
            type="button"
            variant="danger-light"
          >
            {m.action_remove()}
          </Button>
        </div>
      </div>
    );
  }

  return (
    <SimpleDialog
      compactFooter
      footer={
        <>
          {!phone && (
            <div className="mr-auto flex items-center gap-2">
              <UndoButtons footer manager={undo} />
              <LiveStatus status={status} />
            </div>
          )}
          {onRemove && (
            // Wrapped so phones keep it at the end (the footer starts a
            // borderless first button at the content's edge); it reaches
            // into the dialog's side padding, no further, so the dialog does
            // not scroll sideways.
            <div className="-mr-4 ml-auto sm:-mr-5.5">
              <Button
                onClick={onRemove}
                size="lg"
                type="button"
                variant="danger-light"
              >
                {m.editor_remove_card()}
              </Button>
            </div>
          )}
        </>
      }
      onClose={onClose}
      open
      status={<LiveStatus compact status={status} />}
      title={
        <span className="flex items-center gap-2.5">
          {m.flashcards_edit_card()}
          <span className="t-meta rounded-full bg-surface-hover-bg px-2 py-0.5 font-medium text-fg-muted">
            {index + 1}/{cards.length}
          </span>
        </span>
      }
      width={1000}
    >
      {/* Note-embedded sets pass no title: their name is never shown. */}
      {setTitle && (
        <p className="t-meta mb-3 truncate text-fg-muted sm:-mt-2">
          {setTitle}
        </p>
      )}
      <Tabs
        className="mb-4 md:hidden"
        onChange={(value) => setPreview(value === 'preview')}
        tabs={[
          { label: m.action_edit(), value: 'edit' },
          { label: m.editor_embed_preview(), value: 'preview' },
        ]}
        value={preview ? 'preview' : 'edit'}
      />
      <div className="grid md:grid-cols-2 md:items-center md:gap-x-14">
        <div
          className={cn(
            'min-w-0 flex-col gap-4 md:flex md:self-stretch',
            preview ? 'hidden' : 'flex'
          )}
        >
          <div className="flex flex-col gap-1.5">
            <div className="flex min-h-7 items-center justify-between gap-2">
              <label className="flex-1" htmlFor={FIELD.front}>
                <InputTitle
                  count={{ max: MAX_FRONT, value: textLength(front.value) }}
                >
                  {m.editor_card_front()}
                </InputTitle>
              </label>
              {!frontVisual && addVisual('front')}
            </div>
            <div data-content-surface="flashcards">
              <Input
                autoFocus
                id={FIELD.front}
                maxLength={MAX_FRONT}
                onChange={front.onChange}
                ref={front.ref}
                value={front.value}
              />
            </div>
            {frontVisual && visualPanel('front', frontVisual)}
            {imageError?.face === 'front' && (
              <InputError>{imageError.message}</InputError>
            )}
          </div>
          <div className="flex flex-col gap-1.5 md:grow">
            <div className="flex min-h-7 items-center justify-between gap-2">
              <label className="flex-1" htmlFor={FIELD.back}>
                <InputTitle
                  count={{ max: MAX_BACK, value: textLength(back.value) }}
                >
                  {m.editor_card_back()}
                </InputTitle>
              </label>
              {!backVisual && addVisual('back')}
            </div>
            <Textarea
              className={cn(
                'max-h-[10lh] min-h-44 rounded-input md:min-h-32 md:grow',
                (frontVisual || backVisual) && 'min-h-20 sm:min-h-32'
              )}
              data-content-surface="flashcards"
              id={FIELD.back}
              maxLength={MAX_BACK}
              onChange={back.onChange}
              ref={back.ref}
              value={back.value}
            />
            {backVisual && visualPanel('back', backVisual)}
            {imageError?.face === 'back' && (
              <InputError>{imageError.message}</InputError>
            )}
          </div>
          <input
            accept={IMAGE_ACCEPT}
            className="hidden"
            onChange={(event) => {
              const file = event.target.files?.[0];
              event.target.value = '';
              if (file) void pick(inputFace.current, file);
            }}
            ref={fileInput}
            type="file"
          />
        </div>
        <div
          className={cn(
            'min-w-0 flex-col gap-1.5 md:flex',
            preview ? 'flex' : 'hidden'
          )}
        >
          <div className="flex items-center justify-end gap-2 md:min-h-7 md:justify-between">
            <div className="hidden md:block">
              <InputTitle>{m.editor_embed_preview()}</InputTitle>
            </div>
            <span className="t-meta text-fg-muted">
              {m.flashcards_click_to_flip()}
            </span>
          </div>
          <CardPreview
            card={card}
            key={`${visualId(frontVisual)}/${visualId(backVisual)}`}
          />
        </div>
      </div>
      {filmFace && (
        <CardFilmPick
          onClose={() => setFilmFace(null)}
          onClosed={() => document.getElementById(FIELD[filmFace])?.focus()}
          onPick={(fileId) => setCardVisual(doc, cardId, filmFace, { fileId })}
          setId={setId}
        />
      )}
    </SimpleDialog>
  );
}

/** Manim film's pick list: the set's workspace films, or the person's own
 * films in no workspace for a set in none, as a note's film picks. */
function CardFilmPick({
  setId,
  onClose,
  onClosed,
  onPick,
}: {
  setId: string;
  onClose: () => void;
  onClosed: () => void;
  onPick: (fileId: string) => void;
}) {
  const { data: set } = useMaterial(setId);
  if (!set) return null;
  return (
    <Suspense fallback={null}>
      <EmbedPickDialog
        kind="film"
        onClose={onClose}
        onClosed={onClosed}
        onInsert={onPick}
        workspaceId={set.workspaceId}
      />
    </Suspense>
  );
}
