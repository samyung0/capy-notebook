import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import type * as Y from 'yjs';
import { uploadEditorAsset } from '@/api/editorAssets';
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
import type { FigureType } from '@/features/figures/figureMap';
import { newVisualBlock } from '@/features/figures/newVisualBlock';
import type { PlotBlock } from '@/features/questions/types';
import { m } from '@/i18n';
import { cn } from '@/lib/cn';
import { errorCopy } from '@/lib/errors';
import { IMAGE_ACCEPT } from '@/lib/fitImage';
import { textLength } from '@/lib/textLength';
import { CardPreview } from './CardStack';
import { CardImage, CardModel } from './CardView';
import { bindFigure, type Face, insertFigure } from './cardFigures';
import { cardFigure } from './content';
import {
  cardFace,
  MAX_BACK,
  MAX_FRONT,
  readCards,
  setCardImage,
  useCards,
} from './liveSet';

const FigureEditor = lazy(() => import('./FigureEditor'));
const names = {
  chart: m.editor_chart,
  graph: m.editor_graph,
  plot: m.editor_plot,
};

/** Edits one card of a live set: every field writes to the set as you type
 * and the picked image uploads at once (Epo 2026-10-10). No Save or Cancel:
 * the dialog closes with its X or Esc; Undo and Redo undo this user's own
 * edits to the set. */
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
  const [editing, setEditing] = useState<{
    face: Face;
    binding: ReturnType<typeof bindFigure>;
    draft?: PlotBlock;
  } | null>(null);
  const [preview, setPreview] = useState(false);
  const [picking, setPicking] = useState(false);
  const [imageError, setImageError] = useState('');
  const fileInput = useRef<HTMLInputElement>(null);
  // Closing the dialog cancels an image still waiting in the upload line.
  const pickAbort = useRef<AbortController | null>(null);
  useEffect(() => () => pickAbort.current?.abort(), []);

  async function pick(file: File) {
    setPicking(true);
    setImageError('');
    pickAbort.current?.abort();
    const controller = new AbortController();
    pickAbort.current = controller;
    try {
      // Compressed by the upload itself.
      const { assetId } = await uploadEditorAsset(setId, file, 'image', {
        signal: controller.signal,
      });
      // Someone may have removed the card while the image uploaded.
      if (
        readCards(doc).some(
          (c) =>
            c.id === cardId &&
            !c.frontFigure &&
            c.image?.assetId === card.image?.assetId
        )
      )
        setCardImage(doc, cardId, { assetId });
    } catch (error) {
      if (!controller.signal.aborted)
        setImageError(errorCopy(error, m.question_ui_upload_failed()));
    } finally {
      setPicking(false);
    }
  }

  const phone = useIsPhone();
  // Removed by someone else (or Undo of its insert): nothing left to edit.
  useEffect(() => {
    if (!card) onClose();
  }, [card, onClose]);
  if (!card) return null;
  function edit(face: Face) {
    const binding = bindFigure(doc, cardId, face);
    if (binding) setEditing({ binding, face });
  }
  function add(face: Face, type: FigureType) {
    const block = newVisualBlock(type);
    if (block.type === 'plot') {
      setEditing({ binding: null, draft: block, face });
      return;
    }
    insertFigure(doc, cardId, face, block);
    edit(face);
  }
  function controls(face: Face) {
    const block = cardFigure(
      face === 'front' ? card.frontFigure : card.backFigure
    );
    if (block)
      return (
        <div className="flex shrink-0 gap-1">
          <Button
            iconLeft="pencil"
            onClick={() => edit(face)}
            size="sm"
            type="button"
            variant="outline"
          >
            {names[block.type]()}
          </Button>
          <Button
            aria-label={m.action_remove()}
            iconLeft="trash"
            onClick={() => bindFigure(doc, cardId, face)?.remove()}
            size="sm"
            type="button"
            variant="outline"
          />
        </div>
      );
    return (
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            disabled={face === 'front' && picking}
            iconLeft="plus"
            size="sm"
            type="button"
            variant="outline"
          >
            {m.flashcards_add_visual()}
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          {face === 'front' && (
            <>
              <DropdownMenuItem onSelect={() => fileInput.current?.click()}>
                <Icon name="image" />
                {m.flashcards_add_image()}
              </DropdownMenuItem>
              <DropdownMenuItem
                onSelect={async () => {
                  const { importChemical } = await import(
                    '@/features/chemistry/panel'
                  );
                  const result = await importChemical();
                  if (result && fileInput.current) await pick(result.file);
                }}
              >
                <Icon name="image" />
                {m.chem_structure()}
              </DropdownMenuItem>
            </>
          )}
          {(['chart', 'plot', 'graph'] as const).map((type) => (
            <DropdownMenuItem key={type} onSelect={() => add(face, type)}>
              <Icon name={type} />
              {names[type]()}
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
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
              <label className="flex-1" htmlFor="card-front">
                <InputTitle
                  count={{ max: MAX_FRONT, value: textLength(front.value) }}
                >
                  {m.editor_card_front()}
                </InputTitle>
              </label>
              {!card.image && controls('front')}
            </div>
            <div data-content-surface="flashcards">
              <Input
                autoFocus
                id="card-front"
                maxLength={MAX_FRONT}
                onChange={front.onChange}
                ref={front.ref}
                value={front.value}
              />
            </div>
            {card.image && (
              <div className="overflow-hidden rounded-input border border-line">
                <CardImage
                  assetId={card.image.assetId}
                  className="max-h-36 w-full p-2 sm:max-h-44"
                />
                <CardModel assetId={card.image.assetId} />
                <div className="flex flex-wrap items-center justify-end gap-1 border-divider border-t bg-page p-1">
                  <Button
                    disabled={picking}
                    iconLeft="upload"
                    onClick={() => fileInput.current?.click()}
                    size="sm"
                    type="button"
                    variant="ghost-hover"
                  >
                    {m.question_ui_replace()}
                  </Button>
                  <Button
                    disabled={picking}
                    iconLeft="trash"
                    onClick={() => setCardImage(doc, cardId, undefined)}
                    size="sm"
                    type="button"
                    variant="danger-light"
                  >
                    {m.action_remove()}
                  </Button>
                </div>
              </div>
            )}
            <input
              accept={IMAGE_ACCEPT}
              className="hidden"
              onChange={(event) => {
                const file = event.target.files?.[0];
                event.target.value = '';
                if (file) void pick(file);
              }}
              ref={fileInput}
              type="file"
            />
            <InputError>{imageError}</InputError>
          </div>
          <div className="flex flex-col gap-1.5 md:grow">
            <div className="flex min-h-7 items-center justify-between gap-2">
              <label className="flex-1" htmlFor="card-back">
                <InputTitle
                  count={{ max: MAX_BACK, value: textLength(back.value) }}
                >
                  {m.editor_card_back()}
                </InputTitle>
              </label>
              {controls('back')}
            </div>
            <Textarea
              className={cn(
                'max-h-[10lh] min-h-44 rounded-input md:min-h-32 md:grow',
                card.image && 'min-h-20 sm:min-h-32'
              )}
              data-content-surface="flashcards"
              id="card-back"
              maxLength={MAX_BACK}
              onChange={back.onChange}
              ref={back.ref}
              value={back.value}
            />
          </div>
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
          <CardPreview card={card} key={card.image?.assetId} />
        </div>
      </div>
      {editing && (
        <Suspense fallback={null}>
          <FigureEditor
            binding={editing.binding}
            draft={editing.draft}
            insert={(block) => insertFigure(doc, cardId, editing.face, block)}
            onClose={() => setEditing(null)}
          />
        </Suspense>
      )}
    </SimpleDialog>
  );
}
