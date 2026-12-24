import { DefaultTool } from '@blocksuite/affine/blocks/surface';
import { StoreExtensionProvider } from '@blocksuite/affine/ext-loader';
import { Bound } from '@blocksuite/affine/global/gfx';
import {
  type BlockStdScope,
  BlockViewExtension,
  FlavourExtension,
  GfxBlockComponent,
} from '@blocksuite/affine/std';
import {
  type GfxCommonBlockProps,
  GfxCompatible,
  type GfxController,
  GfxViewInteractionExtension,
} from '@blocksuite/affine/std/gfx';
import { RANGE_SYNC_EXCLUDE_ATTR } from '@blocksuite/affine/std/inline';
import {
  BlockModel,
  BlockSchemaExtension,
  defineBlockSchema,
  type ExtensionType,
} from '@blocksuite/affine/store';
import { css, html, nothing } from 'lit';
import { styleMap } from 'lit/directives/style-map.js';
import { literal } from 'lit/static-html.js';
import type { MaterialPreview } from '@/api/types';
import {
  adoptMaterialHost,
  type CardMaterialKind,
  materialHostOf,
  releaseMaterialHost,
  type StudyCardKind,
} from '@/features/canvas/materialCardHosts';
import { youtubeWatchUrl } from '@/features/materials/youtubeUrl';
import { m } from '@/i18n';
import { copiesOnCanvas } from './boardClipboard';
import { isWebAddress } from './boardPictureData';

/** Cards on the workspace canvas (Epo 2026-11-09): a link (a YouTube video shows its
 * poster) and a quiz or flashcard set from the workspace. A placed quiz or set is the
 * runner itself, answered on the canvas: the block lends the page one host element per
 * card (the registry below) and the page renders the note embed's `AppEmbedView` into
 * it. A link opens on a double click in a new tab, a material in the workspace. */

type Common = { rotate: number } & Omit<GfxCommonBlockProps, 'scale'>;
const common = (): Common => ({
  index: 'a0',
  lockedBySelf: false,
  rotate: 0,
  xywh: '[0,0,0,0]',
});
const onSurface = {
  children: [],
  parent: ['affine:surface'],
  role: 'content' as const,
  version: 1,
};

/** The card kinds and their placed sizes come from the host registry. */
export {
  type CardMaterialKind,
  materialCardSize,
  type StudyCardKind,
} from '@/features/canvas/materialCardHosts';

export const LINK_FLAVOUR = 'affine:embed-capy-link';
export const MATERIAL_FLAVOUR = 'affine:embed-capy-material';

type LinkProps = Common & { url: string; videoId: string };
type MaterialProps = Common & {
  kind: CardMaterialKind;
  materialId: string;
  /** The title when it was placed, shown if the workspace no longer lists it. */
  title: string;
};

export class LinkBlockModel extends GfxCompatible<LinkProps>(BlockModel) {}
export class MaterialBlockModel extends GfxCompatible<MaterialProps>(
  BlockModel
) {}

const LinkBlockSchema = defineBlockSchema({
  flavour: LINK_FLAVOUR,
  metadata: onSurface,
  props: (): LinkProps => ({ ...common(), url: '', videoId: '' }),
  toModel: () => new LinkBlockModel(),
});
const MaterialBlockSchema = defineBlockSchema({
  flavour: MATERIAL_FLAVOUR,
  metadata: onSurface,
  props: (): MaterialProps => ({
    ...common(),
    kind: 'quiz',
    materialId: '',
    title: '',
  }),
  toModel: () => new MaterialBlockModel(),
});

/** What the workspace page lends the canvas: its quizzes and sets (with their
 * stored previews, for the panel's thumbnails) and the films the person can
 * place, each list `undefined` until all of it has loaded, opening one, and making a new one (Epo 2026-11-09: the New tile creates it unfiled,
 * places it and opens its editor). The account's Canvas page lends the same for
 * every quiz and set the person can open (Epo 2026-11-13). */
export type WorkspaceLink = {
  id: string;
  kind: CardMaterialKind;
  title: string;
  preview?: MaterialPreview;
  /** On the account's page, the workspace it sits in; none when in none. */
  workspace?: { iconId?: string; iconImageUrl?: string; name: string };
};
export type WorkspaceLinks = {
  /** The account's Canvas page: each tile says its workspace, and New makes one
   * in no workspace. */
  account?: boolean;
  materials: () => WorkspaceLink[] | undefined;
  films: () => WorkspaceLink[] | undefined;
  /** A quiz or set in its editor, a film in the file viewer. */
  open: (materialId: string, kind: CardMaterialKind) => void;
  create: (kind: StudyCardKind) => Promise<{ id: string; title: string }>;
  /** Links a film this tab put on the canvas into it, so that it plays for
   * whoever opens the canvas (Epo 2026-12-24). */
  linkFilm: (fileId: string) => void;
};
const lent = new WeakMap<BlockStdScope, WorkspaceLinks>();
/** The material cards on screen, redrawn when the workspace's list changes. */
const shown = new Set<MaterialBlockComponent>();
export const refreshMaterialCards = () => {
  for (const card of shown) card.requestUpdate();
};
export const lendWorkspace = (std: BlockStdScope, links: WorkspaceLinks) =>
  lent.set(std, links);
export const workspaceOf = (std: BlockStdScope) => lent.get(std);

/** What the body swallows under the Select tool, so BlockSuite neither selects nor
 * drags nor pans nor takes the keys from inside the runner, and its clipboard handlers
 * on the document (which cut or copy the selected card) never see a cut, copy or paste
 * in a field (`beforeinput` is Android's Backspace). React's own listeners sit on the
 * host element itself (a portal container), so they still run. */
const BODY_EVENTS = [
  'pointerdown',
  'pointerup',
  'click',
  'dblclick',
  'wheel',
  'keydown',
  'keyup',
  'beforeinput',
  'cut',
  'copy',
  'paste',
] as const;

const CARD_STYLES = css`
  .capy-card {
    box-sizing: border-box;
    display: flex;
    flex-direction: column;
    gap: 6px;
    width: 100%;
    height: 100%;
    padding: 12px 14px;
    overflow: hidden;
    border: 1px solid var(--affine-border-color);
    border-radius: 6px;
    background: var(--affine-background-overlay-panel-color);
    color: var(--affine-text-primary-color);
    font-family: var(--affine-font-family);
    user-select: none;
  }
  .capy-card .row {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
  }
  .capy-card .title {
    overflow: hidden;
    font-size: 14px;
    font-weight: 600;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .capy-card .meta {
    overflow: hidden;
    color: var(--affine-text-secondary-color);
    font-size: 12.5px;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .capy-card.gone {
    opacity: 0.55;
  }
  /* A runner card: its header row is what moves and selects it, and the body below
     holds the page's React host. */
  .capy-card.capy-run {
    gap: 0;
    padding: 0;
  }
  .capy-card.capy-run .head {
    padding: 8px 10px;
    border-bottom: 1px solid var(--affine-border-color);
  }
  .capy-card.capy-run .kind {
    margin-left: auto;
    color: var(--affine-text-secondary-color);
    font-size: 12.5px;
    white-space: nowrap;
  }
  .capy-card-body {
    flex: 1;
    min-width: 0;
    min-height: 0;
    overflow: auto;
    user-select: text;
  }
  .capy-video {
    position: relative;
    width: 100%;
    height: 100%;
    overflow: hidden;
    border-radius: 6px;
    background: #000;
  }
  .capy-video img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    pointer-events: none;
  }
  .capy-video .play {
    position: absolute;
    inset: 0;
    display: grid;
    place-items: center;
  }
`;

/** A card turned by the selection frame's knob, about its middle (Epo 2026-11-13,
 * F1): the host's transform is BlockSuite's place on the canvas, so the card
 * inside it turns, as a picture does. */
const turned = ({ props }: { props: { rotate: number } }) =>
  styleMap({ transform: props.rotate ? `rotate(${props.rotate}deg)` : '' });

/** Checked again here: a peer's change reaches the board after its load check. */
const opensNewTab = (url: string) => {
  if (isWebAddress(url)) window.open(url, '_blank', 'noopener,noreferrer');
};

class LinkBlockComponent extends GfxBlockComponent<LinkBlockModel> {
  static override styles = CARD_STYLES;

  override connectedCallback() {
    super.connectedCallback();
    this.disposables.addFromEvent(this, 'dblclick', () => {
      const { url, videoId } = this.model.props;
      opensNewTab(videoId ? youtubeWatchUrl(videoId) : url);
    });
  }

  override renderGfxBlock() {
    const { url, videoId } = this.model.props;
    if (videoId)
      return html`<div class="capy-video" style=${turned(this.model)}>
        <img
          alt=""
          referrerpolicy="no-referrer"
          src="https://i.ytimg.com/vi/${encodeURIComponent(videoId)}/hqdefault.jpg"
        />
        <div class="play">
          <svg width="56" height="40" viewBox="0 0 56 40" aria-hidden="true">
            <rect width="56" height="40" rx="10" fill="#e03131" />
            <path d="M23 13v14l12-7Z" fill="#fff" />
          </svg>
        </div>
      </div>`;
    let host = url;
    try {
      host = new URL(url).hostname;
    } catch {
      // Shown as typed.
    }
    return html`<div class="capy-card" style=${turned(this.model)}>
      <div class="row"><span class="title">${host}</span></div>
      <span class="meta">${url}</span>
    </div>`;
  }
}

class MaterialBlockComponent extends GfxBlockComponent<MaterialBlockModel> {
  static override styles = CARD_STYLES;

  /** The page's element for this card, the same one across re-creations. */
  private body: HTMLDivElement | null = null;

  /** The workspace's entry for this card's material: `undefined` while the list is
   * still loading, `null` once it isn't there (gone, or a board with no workspace). */
  private listed() {
    const { kind, materialId } = this.model.props;
    const links = workspaceOf(this.std);
    if (!links) return null;
    const all = kind === 'film' ? links.films() : links.materials();
    if (!all) return;
    return all.find(({ id }) => id === materialId) ?? null;
  }

  private adopt() {
    const { kind, materialId } = this.model.props;
    this.body = adoptMaterialHost(this.model.id, { kind, materialId });
    // The runner's own fields (a long answer is a Plate editor) keep their
    // caret: BlockSuite's text selection would otherwise read a caret outside
    // its own lines as invalid and remove it at each key.
    this.body.setAttribute(RANGE_SYNC_EXCLUDE_ATTR, 'true');
    return this.body;
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    shown.delete(this);
    releaseMaterialHost(this.model.id);
  }

  override connectedCallback() {
    super.connectedCallback();
    shown.add(this);
    const body = this.adopt();
    for (const type of BODY_EVENTS)
      this.disposables.addFromEvent(body, type, (event: Event) => {
        event.stopPropagation();
        // The app's menus and popovers close on a press outside them through document
        // listeners, which a stopped press never reaches: they hear a copy whose
        // target is the document itself, outside any of them.
        if (type === 'pointerdown' && event instanceof PointerEvent)
          document.dispatchEvent(new PointerEvent('pointerdown', event));
      });
  }

  /** The card is pointed at another material, or renamed: the page's host follows. */
  override updated(changed: Map<string, unknown>) {
    super.updated(changed);
    const { kind, materialId } = this.model.props;
    const held = this.body && materialHostOf(this.model.id);
    if (held && (held.kind !== kind || held.materialId !== materialId))
      this.adopt();
  }

  override renderGfxBlock() {
    const { kind, title } = this.model.props;
    const listed = this.listed();
    // An unloaded list isn't a missing material: the runner host, its body loading.
    // A film plays through the canvas, listed or not, and its body says when it
    // can't be shown (Epo 2026-12-24).
    const runs =
      listed !== null || (kind === 'film' && !!workspaceOf(this.std));
    const what =
      kind === 'quiz'
        ? m.drawing_board_quiz()
        : kind === 'film'
          ? m.drawing_board_film()
          : m.drawing_board_flashcards();
    const icon =
      kind === 'film'
        ? html`<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#209fb5" stroke-width="1.8" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="2.5" /><path d="M10 9.5v5l4.5-2.5Z" fill="#209fb5" /></svg>`
        : kind === 'quiz'
          ? html`<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#1e96eb" stroke-width="1.8" stroke-linejoin="round" aria-hidden="true"><path d="M13 3 5 13.5h6L10 21l8-10.5h-6L13 3Z" /></svg>`
          : html`<svg width="18" height="18" viewBox="0 0 32 30" aria-hidden="true"><rect x="9" y="3" width="20" height="14" rx="2" fill="none" stroke="currentColor" transform="rotate(8 19 10)" /><rect x="4" y="9" width="20" height="14" rx="2" fill="#e8798f" /></svg>`;
    // The header moves and selects the card, and opens the material for editing on a
    // double click; the body below is the runner (Epo 2026-11-09).
    return html`<div
      class=${runs ? 'capy-card capy-run' : 'capy-card gone'}
      style=${turned(this.model)}
    >
      <div
        class="row head"
        @dblclick=${() => {
          if (listed)
            workspaceOf(this.std)?.open(this.model.props.materialId, kind);
        }}
      >
        ${icon}
        <span class="title">${listed?.title ?? title}</span>
        ${runs ? html`<span class="kind">${what}</span>` : nothing}
      </div>
      ${
        runs
          ? this.body
          : html`<span class="meta"
              >${what} · ${m.drawing_board_card_gone()}</span
            >`
      }
    </div>`;
  }
}

for (const [tag, element] of [
  ['capy-link-card', LinkBlockComponent],
  ['capy-material-card', MaterialBlockComponent],
] as const)
  if (!customElements.get(tag)) customElements.define(tag, element);

/** Their schemas, for every board's store: a board that may not hold one refuses it
 * on load (board catalog). */
export class CardsStoreExtension extends StoreExtensionProvider {
  override name = 'capy-cards';

  override setup(context: Parameters<StoreExtensionProvider['setup']>[0]) {
    super.setup(context);
    context.register([
      BlockSchemaExtension(LinkBlockSchema),
      BlockSchemaExtension(MaterialBlockSchema),
    ]);
  }
}

export const cardViews: ExtensionType[] = [
  FlavourExtension(LINK_FLAVOUR),
  BlockViewExtension(LINK_FLAVOUR, literal`capy-link-card`),
  GfxViewInteractionExtension(LINK_FLAVOUR, {
    resizeConstraint: { lockRatio: true },
  }),
  copiesOnCanvas(LINK_FLAVOUR, ['url', 'videoId']),
  FlavourExtension(MATERIAL_FLAVOUR),
  BlockViewExtension(MATERIAL_FLAVOUR, literal`capy-material-card`),
  GfxViewInteractionExtension(MATERIAL_FLAVOUR, {
    // Room for a question with its options, or a card's front.
    resizeConstraint: { minHeight: 140, minWidth: 240 },
  }),
  copiesOnCanvas(MATERIAL_FLAVOUR, ['kind', 'materialId', 'title']),
];

/** A card in the view's middle, `w` × `h` screen pixels. */
export function addCard(
  gfx: GfxController,
  flavour: typeof LINK_FLAVOUR | typeof MATERIAL_FLAVOUR,
  props: Partial<LinkProps> | Partial<MaterialProps>,
  [w, h]: [number, number]
) {
  const surface = gfx.surface;
  if (!surface) return;
  const { centerX, centerY, zoom } = gfx.viewport;
  const box = new Bound(
    centerX - w / zoom / 2,
    centerY - h / zoom / 2,
    w / zoom,
    h / zoom
  );
  gfx.doc.captureSync();
  const id = gfx.doc.addBlock(
    flavour,
    { ...props, xywh: box.serialize() },
    surface.id
  );
  // Whatever tool was on (the pen, say), Select takes over (Epo 2026-11-13).
  gfx.tool.setTool(DefaultTool);
  gfx.selection.set({ editing: false, elements: [id] });
  return id;
}
