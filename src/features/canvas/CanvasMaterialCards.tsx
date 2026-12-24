import {
  lazy,
  Suspense,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import { useMaterial } from '@/api/hooks';
import type { MaterialListItem, MaterialPreview } from '@/api/types';
import { ThumbnailPanel } from '@/components/app/ThumbnailPanel';
import { useNearScreen } from '@/features/collaboration/useNearScreen';
import { FilmEmbed } from '@/features/films/FilmEmbed';
import { ItemFilms } from '@/features/films/ItemFilms';
import { EmbedLoading } from '@/features/materials/embeds/EmbedView';
import { materialIconName } from '@/lib/fileIcons';
import { type OpenLink, OpenLinkContext, scopedOpenLink } from '@/lib/openLink';
import {
  type MaterialCardHost,
  onMaterialHosts,
  type StudyCardKind,
  setCardEditable,
} from './materialCardHosts';

/** The runner a note's embed uses, loaded when a card first comes near the
 * screen. */
const AppEmbed = lazy(() =>
  import('@/features/materials/embeds/AppEmbed').then((mod) => ({
    default: mod.AppEmbedView,
  }))
);

type Placed = MaterialCardHost & { id: string };
type Listed = Pick<MaterialListItem, 'id' | 'preview'>;

/** The quiz and flashcard cards placed on the workspace canvas (Epo 2026-11-09):
 * each one is the real runner, answered and checked on the canvas. The board lends
 * one host element per card and this renders the runner into it through a portal, so
 * the page's providers (the account's reads, i18n, error boundaries) are the
 * runner's own. A card out of view draws the material's stored preview instead.
 *
 * A card's Edit is on the board's toolbar (Epo 2026-11-13), for a card whose
 * material the person may edit: this tells the board which those are
 * (`setCardEditable`). It opens the material in the page's dialog, never in the
 * card, which is too small to edit in (Epo 2026-12-07). */
export function CanvasMaterialCards({
  canvasId,
  link,
  materials,
}: {
  canvasId: string;
  /** The page's URL for what fills the screen: a card's drawing answer is
   * named there under the card's id. */
  link?: OpenLink;
  /** The quizzes and sets the board's links list (`useCanvasLinks`),
   * `undefined` until the list has loaded; the card's own header says when a
   * placed one is gone. */
  materials: Listed[] | undefined;
}) {
  const [cards, setCards] = useState<Placed[]>([]);
  useEffect(
    () =>
      onMaterialHosts((placed) =>
        setCards(
          [...placed].map(([id, card]) => ({
            ...card,
            id,
          }))
        )
      ),
    []
  );
  if (!cards.length) return null;
  return (
    <ItemFilms materialId={canvasId}>
      <PlacedCards cards={cards} link={link ?? null} materials={materials} />
    </ItemFilms>
  );
}

function PlacedCards({
  cards,
  link,
  materials,
}: {
  cards: Placed[];
  link: OpenLink | null;
  materials: Listed[] | undefined;
}) {
  // The list carries each one's stored preview (a card whose preview isn't
  // stored falls back to the kind's icon).
  const listed = useMemo(
    () => materials && new Map(materials.map((item) => [item.id, item])),
    [materials]
  );
  return (
    <>
      {cards.map(({ host, id, kind, materialId }) =>
        createPortal(
          <OpenLinkContext.Provider value={scopedOpenLink(link, id)}>
            {kind === 'film' ? (
              // The film itself, view-only (Epo 2026-11-27), through the
              // canvas for a reader who can't open its file.
              <FilmEmbed contain fileId={materialId} />
            ) : (
              <CanvasMaterial
                blockId={id}
                kind={kind}
                listed={listed?.has(materialId)}
                materialId={materialId}
                preview={listed?.get(materialId)?.preview}
              />
            )}
          </OpenLinkContext.Provider>,
          host,
          id
        )
      )}
    </>
  );
}

function CanvasMaterial({
  blockId,
  kind,
  listed,
  materialId,
  preview,
}: {
  blockId: string;
  kind: StudyCardKind;
  /** `undefined` while the workspace's list loads. */
  listed: boolean | undefined;
  materialId: string;
  preview?: MaterialPreview;
}) {
  const box = useRef<HTMLDivElement>(null);
  const { near } = useNearScreen(box);
  // Who may edit its content, read once the card is near (a set's runner reads
  // it anyway); an owner at their storage limit can't.
  const { data: material } = useMaterial(near ? materialId : null, {
    errorBoundary: false,
  });
  const editable = !!material?.capabilities.canEditContent && !!listed;
  // The URL names this card's drawing answer, but the workspace no longer lists
  // its quiz.
  const link = useContext(OpenLinkContext);
  const named = link?.opened != null;
  useEffect(() => {
    if (named && listed === false) link?.gone();
  }, [named, listed]);
  useEffect(() => {
    setCardEditable(blockId, editable);
    return () => setCardEditable(blockId, false);
  }, [blockId, editable]);
  // The workspace no longer lists it: the card's own chrome says so.
  if (listed === false) return null;
  return (
    <div className="flex h-full min-h-0 flex-col p-3" ref={box}>
      <div className="min-h-0 flex-1">
        {listed === undefined ? (
          <EmbedLoading />
        ) : near ? (
          <Suspense fallback={<EmbedLoading />}>
            {/* The workspace's own quiz or set, not a note's copy: there is no
                owner to wait for, so no ownerId. Its films are its own, not the
                canvas's. */}
            <ItemFilms materialId={materialId}>
              <AppEmbed
                fill
                live={false}
                materialId={materialId}
                refKind={kind}
              />
            </ItemFilms>
          </Suspense>
        ) : (
          <ThumbnailPanel icon={materialIconName(kind)} preview={preview} />
        )}
      </div>
    </div>
  );
}
