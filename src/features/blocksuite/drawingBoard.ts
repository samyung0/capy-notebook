import { hasModel, modelFile, pictureModel } from '@/lib/modelPicture';
import '@toeverything/theme/style.css';
import './chrome.css';
import { toastText } from './chromeLabels';
import './drawingBoard.css';
import { setImageUploadHandler } from '@blocksuite/affine/blocks/image';
import { ImageStoreExtension } from '@blocksuite/affine/blocks/image/store';
import { ImageViewExtension } from '@blocksuite/affine/blocks/image/view';
import { ListStoreExtension } from '@blocksuite/affine/blocks/list/store';
import { ListViewExtension } from '@blocksuite/affine/blocks/list/view';
import {
  closeNoteSizes,
  dropNoteSizes,
  measureNoteSizesAgain,
  openNoteSizes,
  saveNoteSizes,
  selectNoteSizes,
} from '@blocksuite/affine/blocks/note';
import { NoteStoreExtension } from '@blocksuite/affine/blocks/note/store';
import { NoteViewExtension } from '@blocksuite/affine/blocks/note/view';
import { ParagraphStoreExtension } from '@blocksuite/affine/blocks/paragraph/store';
import { ParagraphViewExtension } from '@blocksuite/affine/blocks/paragraph/view';
import { RootStoreExtension } from '@blocksuite/affine/blocks/root/store';
import { RootViewExtension } from '@blocksuite/affine/blocks/root/view';
import {
  CanvasRenderer,
  DefaultTool,
  EdgelessClipboardConfig,
  EdgelessClipboardConfigIdentifier,
  EdgelessCRUDIdentifier,
  ExportManager,
  Overlay,
  type SurfaceBlockComponent,
} from '@blocksuite/affine/blocks/surface';
import { SurfaceStoreExtension } from '@blocksuite/affine/blocks/surface/store';
import { SurfaceViewExtension } from '@blocksuite/affine/blocks/surface/view';
import { setToastHandler } from '@blocksuite/affine/components/toast';
import {
  StoreExtensionManager,
  type ViewExtensionContext,
  ViewExtensionManager,
  ViewExtensionProvider,
} from '@blocksuite/affine/ext-loader';
import { FoundationStoreExtension } from '@blocksuite/affine/foundation/store';
import { FoundationViewExtension } from '@blocksuite/affine/foundation/view';
import { BrushStoreExtension } from '@blocksuite/affine/gfx/brush/store';
import { BrushViewExtension } from '@blocksuite/affine/gfx/brush/view';
import { ConnectorStoreExtension } from '@blocksuite/affine/gfx/connector/store';
import { ConnectorViewExtension } from '@blocksuite/affine/gfx/connector/view';
import { GroupStoreExtension } from '@blocksuite/affine/gfx/group/store';
import { GroupViewExtension } from '@blocksuite/affine/gfx/group/view';
import {
  MindMapDragExtension,
  MindMapIndicatorOverlay,
  MindMapInteraction,
  MindMapView,
  MindmapDomRendererExtension,
  MindmapElementRendererExtension,
  mindmapToolbarExtension,
  shapeMindmapToolbarExtension,
} from '@blocksuite/affine/gfx/mindmap';
import { MindmapStoreExtension } from '@blocksuite/affine/gfx/mindmap/store';
import { MindmapViewExtension } from '@blocksuite/affine/gfx/mindmap/view';
import { NoteViewExtension as GfxNoteViewExtension } from '@blocksuite/affine/gfx/note/view';
import { PanTool } from '@blocksuite/affine/gfx/pointer';
import { PointerViewExtension } from '@blocksuite/affine/gfx/pointer/view';
import { ShapeStoreExtension } from '@blocksuite/affine/gfx/shape/store';
import { ShapeViewExtension } from '@blocksuite/affine/gfx/shape/view';
import { TextStoreExtension } from '@blocksuite/affine/gfx/text/store';
import { TextViewExtension } from '@blocksuite/affine/gfx/text/view';
import { Bound, getCommonBound } from '@blocksuite/affine/global/gfx';
import { InlineCommentViewExtension } from '@blocksuite/affine/inlines/comment/view';
import { FootnoteStoreExtension } from '@blocksuite/affine/inlines/footnote/store';
import { FootnoteViewExtension } from '@blocksuite/affine/inlines/footnote/view';
import {
  LatexEditorInlineManagerExtension,
  LatexEditorUnitSpecExtension,
  LatexInlineSpecExtension,
} from '@blocksuite/affine/inlines/latex';
import { LatexStoreExtension as InlineLatexStoreExtension } from '@blocksuite/affine/inlines/latex/store';
import { LinkStoreExtension } from '@blocksuite/affine/inlines/link/store';
import { LinkViewExtension } from '@blocksuite/affine/inlines/link/view';
import { MentionViewExtension } from '@blocksuite/affine/inlines/mention/view';
import { InlinePresetStoreExtension } from '@blocksuite/affine/inlines/preset/store';
import { InlinePresetViewExtension } from '@blocksuite/affine/inlines/preset/view';
import { ReferenceStoreExtension } from '@blocksuite/affine/inlines/reference/store';
import { ReferenceViewExtension } from '@blocksuite/affine/inlines/reference/view';
import {
  ColorScheme,
  ImageBlockModel,
  MindmapElementModel,
  ShapeElementModel,
} from '@blocksuite/affine/model';
import { ImageAdapter } from '@blocksuite/affine/shared/adapters';
import {
  FeatureFlagService,
  ThemeProvider,
} from '@blocksuite/affine/shared/services';
import {
  BlockStdScope,
  ClipboardAdapterConfigIdentifier,
  isGfxBlockComponent,
  StdIdentifier,
} from '@blocksuite/affine/std';
import {
  type GfxBlockElementModel,
  type GfxController,
  GfxControllerIdentifier,
  type GfxModel,
  InteractivityIdentifier,
  ZOOM_MAX,
  ZOOM_MIN,
  ZOOM_STEP,
} from '@blocksuite/affine/std/gfx';
import {
  type BlockSnapshot,
  type ExtensionType,
  HistoryExtension,
  nanoid,
  type SliceSnapshot,
  type Store,
  Text,
} from '@blocksuite/affine/store';
import { TestWorkspace } from '@blocksuite/affine/store/test';
import { EdgelessAutoConnectViewExtension } from '@blocksuite/affine/widgets/edgeless-auto-connect/view';
import { EdgelessDraggingAreaViewExtension } from '@blocksuite/affine/widgets/edgeless-dragging-area/view';
import { EdgelessSelectedRectViewExtension } from '@blocksuite/affine/widgets/edgeless-selected-rect/view';
import { EdgelessToolbarViewExtension } from '@blocksuite/affine/widgets/edgeless-toolbar/view';
import { SlashMenuViewExtension } from '@blocksuite/affine/widgets/slash-menu/view';
import { ToolbarViewExtension } from '@blocksuite/affine/widgets/toolbar/view';
import { ViewportOverlayViewExtension } from '@blocksuite/affine/widgets/viewport-overlay/view';
import {
  Delete02Icon,
  Download01Icon,
  Redo03Icon,
  Undo03Icon,
} from '@hugeicons/core-free-icons';
import { combinedDarkCssVariables } from '@toeverything/theme';
import { render } from 'lit';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { userToast } from '@/components/ui/userToast';
import { onCardState } from '@/features/canvas/materialCardHosts';
import type { PlaneOpener } from '@/features/graph/planeEditing';
import { contentSizeKilobytes } from '@/features/notes/documentStats';
import { m } from '@/i18n';
import { BOARD_OFFLINE_MARGIN, BOARD_SIZE_SHOWN } from '@/lib/const';
import { fitImageOffThread } from '@/lib/fitImageOffThread';
import { fromBase64, toBase64 } from './base64';
import { anyOutside, mountAnswerArea, storedArea } from './boardArea';
import { BoardBlobSource } from './boardBlobs';
import { ChartElementModel, chartExtensions, openChart } from './boardChart';
import { asImage } from './boardData';
import {
  formulaExtensions,
  formulasDrawn,
  mountSymbolRow,
  openBlankFormula,
} from './boardFormula';
import { forgetFormulas } from './boardFormulaDraw';
import {
  type BoardSizer,
  checkBoardSize,
  gatePresses,
  refusesAdds,
  setBoardFull,
  setBoardSizer,
  TYPING,
} from './boardFull';
import { gateBoardWrites } from './boardGates';
import { IMAGE_SIDE_MAX, QUESTION_FADE, type Vec } from './boardGeometry';
import type { BoardImages } from './boardImages';
import { boardJsonBytes, boardToJson } from './boardJson';
import { boardMathPaste, formulaDelta } from './boardMathPaste';
import { watchNoteLinks } from './boardNoteLinks';
import {
  addPlane,
  openPlane,
  PlaneElementModel,
  planeExtensions,
  planeMarks,
} from './boardPlane';
import './boardChartEditor';
import {
  CardsStoreExtension,
  cardViews,
  lendWorkspace,
  MATERIAL_FLAVOUR,
  type MaterialBlockModel,
  refreshMaterialCards,
  type WorkspaceLinks,
} from './boardCards';
import { decodePicture, inPicture, remeasureOnFonts } from './boardDone';
import { closeBoardEditor, watchBoardEditor } from './boardEditorShell';
import { keepToCatalog, savedCopy } from './boardKeep';
import {
  inlineFormulas,
  inlineFormulasDrawn,
  leftOutOfCopy,
  watchInlineFormulas,
} from './boardLatex';
import { checkSavedBoard } from './boardLoad';
import { BoardMenu } from './boardMenu';
import { PictureStoreExtension, pictureViews } from './boardPicture';
import { setPlaneOpener } from './boardPlaneEditor';
import { boardPresenceView } from './boardPresenceView';
import { readOnlyCopy, TapPanTool } from './boardReadOnly';
import type { BoardKind } from './boardRules';
import { marksOpenOn, openShapeMarks } from './boardShapeMarks';
import { openSolid, SolidElementModel, solidExtensions } from './boardSolid';
import { watchLookAround } from './boardSolidEditor';
import {
  bindStatistics,
  editStatistics,
  StatisticsElementModel,
  statisticsExtensions,
} from './boardStatistics';
import {
  boardToolbar,
  markBoard,
  noLatexMarkdown,
  noteButtonTool,
  outlineNewShapes,
  placePiece,
  refreshMiscLists,
  StampTool,
  setBoardPreview,
  shapeButtonTool,
  sheetTools,
} from './boardTools';
import { unknownStore } from './boardUnknown';
import { unknownViews } from './boardUnknownView';
import { BoardUploads, boardUploads } from './boardUploads';
import { forgetBoard } from './cardBitmap';
import {
  guardQuestion,
  holdsQuestion,
  isQuestionPart,
  questionCopy,
} from './questionLock';
import { followTextEditors, openRoomStore } from './roomStore';
import {
  boardItems,
  COUNTED_KINDS,
  PICTURE_KINDS,
  refusal,
} from './serverDrawn';
import type { StatisticsOpener } from './useStatisticsEditor';

// BlockSuite's notices show in the app's own toast (local change 33), in the
// app's language (chromeLabels.ts). They come as bare English strings, a refusal
// ("Invalid link", "Import failed") read by its wording as a warning, anything
// else ("Copied to clipboard") as a check.
const BLOCKSUITE_REFUSAL = /fail|invalid|can ?not|unable|error/i;
setToastHandler((message) =>
  userToast({
    title: toastText(message),
    variant: BLOCKSUITE_REFUSAL.test(message) ? 'warning' : 'success',
  })
);

// An image BlockSuite is about to store shows as a box on its board while it
// goes up (local change 70, boardUploads.ts).
setImageUploadHandler((std, file, xywh) =>
  boardUploads.get(std)?.begin(file, xywh)
);

const stores = new StoreExtensionManager([
  ImageStoreExtension,
  ListStoreExtension,
  NoteStoreExtension,
  ParagraphStoreExtension,
  RootStoreExtension,
  SurfaceStoreExtension,
  FoundationStoreExtension,
  BrushStoreExtension,
  ConnectorStoreExtension,
  GroupStoreExtension,
  ShapeStoreExtension,
  TextStoreExtension,
  InlineLatexStoreExtension,
  ReferenceStoreExtension,
  FootnoteStoreExtension,
  LinkStoreExtension,
  InlinePresetStoreExtension,
  MindmapStoreExtension,
  PictureStoreExtension,
  CardsStoreExtension,
]);
/** AFFiNE's inline LaTeX specs and its editor's, which note paragraphs need to
 * render, without defining its node and editor menu, which load with KaTeX once
 * the board holds an inline formula (boardLatex.ts). Typing `$$` stays text. */
class InlineLatexViewExtension extends ViewExtensionProvider {
  override name = 'affine-latex-inline';

  override setup(context: ViewExtensionContext) {
    super.setup(context);
    context.register([
      LatexInlineSpecExtension,
      LatexEditorUnitSpecExtension,
      LatexEditorInlineManagerExtension,
    ]);
  }
}

const VIEWS = [
  FoundationViewExtension,
  PointerViewExtension,
  GfxNoteViewExtension,
  BrushViewExtension,
  ShapeViewExtension,
  ConnectorViewExtension,
  GroupViewExtension,
  TextViewExtension,
  ImageViewExtension,
  ListViewExtension,
  NoteViewExtension,
  ParagraphViewExtension,
  SurfaceViewExtension,
  RootViewExtension,
  InlineLatexViewExtension,
  ReferenceViewExtension,
  FootnoteViewExtension,
  MentionViewExtension,
  InlineCommentViewExtension,
  LinkViewExtension,
  InlinePresetViewExtension,
  EdgelessAutoConnectViewExtension,
  EdgelessDraggingAreaViewExtension,
  EdgelessSelectedRectViewExtension,
  EdgelessToolbarViewExtension,
  SlashMenuViewExtension,
  ToolbarViewExtension,
  ViewportOverlayViewExtension,
];
const views = new ViewExtensionManager(VIEWS);

/** AFFiNE's mind map without its own toolbar button: the workspace canvas places one
 * from Misc (Epo 2026-11-09). Its effects (custom elements) still run. */
class MindmapWithoutTool extends MindmapViewExtension {
  override setup(context: ViewExtensionContext) {
    ViewExtensionProvider.prototype.setup.call(this, context);
    context.register([
      MindmapElementRendererExtension,
      MindmapDomRendererExtension,
      mindmapToolbarExtension,
      shapeMindmapToolbarExtension,
      MindMapView,
      MindMapDragExtension,
      MindMapIndicatorOverlay,
      MindMapInteraction,
    ]);
  }
}
/** The workspace canvas's: the question board's and what only it may hold. */
const workspaceViews = new ViewExtensionManager([...VIEWS, MindmapWithoutTool]);
/** A teacher's view: pan and zoom, with no tools or selection toolbar. */
const READ_ONLY_TOOLS = new Set<unknown>([
  EdgelessAutoConnectViewExtension,
  EdgelessDraggingAreaViewExtension,
  EdgelessSelectedRectViewExtension,
  EdgelessToolbarViewExtension,
  SlashMenuViewExtension,
  ToolbarViewExtension,
]);
const readOnlyViews = new ViewExtensionManager(
  VIEWS.filter((view) => !READ_ONLY_TOOLS.has(view))
);
/** A viewer's workspace canvas still draws what only it may hold, and selects
 * to copy: its selection's frame and box (boardReadOnly.ts). */
const READ_ONLY_SELECTS = new Set<unknown>([
  EdgelessDraggingAreaViewExtension,
  EdgelessSelectedRectViewExtension,
]);
const readOnlyWorkspaceViews = new ViewExtensionManager([
  ...VIEWS.filter(
    (view) => !READ_ONLY_TOOLS.has(view) || READ_ONLY_SELECTS.has(view)
  ),
  MindmapWithoutTool,
]);

const PHONE_WIDTH = 768;

// AFFiNE's dark palette under the app's dark themes: they set data-theme to a
// Catppuccin flavour, which AFFiNE's own [data-theme=dark] never matches. On
// <html>, so its popovers outside the board take it too; data-board-light lifts
// it while the marking image is drawn.
// AFFiNE's own dark placeholders and hairlines nearly vanish on its panels
// (rgb(62, 62, 63) on rgb(30, 30, 30)): lifted to readable greys.
const darkPalette = document.createElement('style');
darkPalette.textContent = `html.dark:not([data-board-light]){${Object.entries({
  ...combinedDarkCssVariables,
  '--affine-border-color': 'rgb(64, 64, 68)',
  '--affine-placeholder-color': 'rgb(138, 138, 145)',
})
  .map(([name, value]) => `${name}:${value}`)
  .join(';')}}`;
document.head.append(darkPalette);

/** The board has no frames, but resizing a selection clears their highlight. */
class NoFrameOverlay extends Overlay {
  static override overlayName = 'frame';
  override clear() {}
  override render() {}
}

const surfaceOf = (gfx: GfxController) =>
  gfx.surfaceComponent as SurfaceBlockComponent | null;

/** The plane card the dev pages start with. */
const FIRST_PLANE = { h: 520, ppu: 41, w: 820 };
/** A downloaded image's longest side in pixels: sharp on a screen, and well
 * inside every browser's canvas limit. */
const DOWNLOAD_SIDE_MAX = 4096;
/** The marking image's bytes after the shared compressor. */
const IMAGE_BYTES_MAX = 300 * 1024;

export type DrawingBoardOptions = {
  /** A question board's answer area (boardArea.ts): a dashed box with this label,
   * which the first view fits (Epo 2026-11-07, W3/W4), on screen only; a
   * read-only board draws none. The marking image, Download as image and
   * previews draw exactly what lies inside it, wherever the board keeps it.
   * `movable`, the teacher's question board: under Select, its label or edge
   * drags it alone (Epo 2026-11-23). */
  answerArea?: { label: string; movable?: boolean };
  /** A Canvas part's question (Epo 2026-11-23): without `saved`, the board opens
   * as a copy of the teacher's board (`board`, `save()`'s doc) whose every
   * element and block is part of the question, its area where the teacher put
   * it (questionLock.ts). On a board holding such parts (the copy, a saved
   * answer or draft made from it), pressing or hovering one shows `tip`. */
  question?: { board: string; tip: string };
  /** Room the first fit leaves around the drawing, [top, right, bottom, left] in
   * pixels, for what the page lays over the board (a pinned question, a top bar).
   * Without it, room for the board's own toolbar and undo. */
  fitPadding?: [number, number, number, number];
  /** The board's name now (a canvas's title), for the file Download as image
   * saves; without it, `canvas.png` or `drawing.png`. */
  title?: () => string;
  onChange?: () => void;
  /** Where its image files come from and go: none keeps them on the page only. */
  images?: BoardImages;
  /** Shows a plane card in the page's graph editor; a board that can be edited
   * needs it. */
  openPlane?: PlaneOpener;
  openStatistics?: StatisticsOpener;
  /** A student's answer (Epo 2026-12-05, L1): its planes offer no measured
   * angle sizes or lengths, which would answer the question. */
  answering?: boolean;
  /** A board the server may draw (serverDrawn.ts `isServerDrawn`): a
   * question's canvas or a drawn sample answer. Its formula cards and its
   * planes' refuse a character its picture can't draw (Epo 2026-12-11). */
  serverDrawn?: boolean;
  /** Only teachers editing a question or a sample can copy another canvas. */
  onCopyCanvas?: () => void;
  /** A fresh board starts with a plane card: the dev pages. Every answer starts on the
   * same plain board (Epo 2026-11-06). */
  plane?: boolean;
  /** No tools, nothing opens for editing: pan and zoom, and on a canvas
   * select and copy (boardReadOnly.ts). */
  readOnly?: boolean;
  /** An editor's board that takes no edits as it mounts (`setLocked`). */
  locked?: boolean;
  /** The view the board opens at, in place of the first fit: the one its
   * person had on this canvas a moment ago (`view()`). */
  view?: BoardView;
  /** Without `view`, the one this device kept for the canvas from an earlier
   * open (Q32): taken while anything on the board lies inside it, else the
   * first fit, as a peer may have moved or removed what was there (Epo
   * 2026-11-19, Q35). */
  kept?: BoardView;
  /** A question's answer board or the workspace canvas: what it may hold and its
   * tools (the board catalog). */
  board: BoardKind;
  /** The workspace canvas's quizzes and sets for its cards, and opening one. */
  workspace?: WorkspaceLinks;
  /** `save()`'s `doc`. A board that doesn't check out throws a BoardLoadError. */
  saved?: string;
  /** A canvas's room document, synced: the board edits it in place, and makes
   * no page or canvas of its own (the room's first state holds them). Without
   * it the board is in memory, opened from `saved`: answers and samples. */
  room?: { doc: Y.Doc };
  /** A plane's or chart's full-board editor opened (its card's id) or closed
   * (null), for the page's URL. */
  onEditor?: (cardId: string | null) => void;
};

export { BoardLoadError } from './boardLoad';

/** Where a board is looked at: its centre in board units, and its zoom. */
export type BoardView = { centre: [number, number]; zoom: number };

function downloadBlob(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** The placeholder's words' face: Google Sans Flex Soft at 500, the face the
 * server's picture renderer draws them in. */
const missingFont = (scale: number) =>
  `500 ${14 * scale}px "Google Sans Flex Soft", sans-serif`;

/** An image block whose file cannot load (deleted, gone, not readable), in
 * a downloaded image and in Done's: a light box at its place saying so (Epo
 * 2026-11-20, Q43; 2026-12-10, a board never fails on a picture it cannot
 * load). The server's picture renderer draws the same box
 * (`collaboration-rs/crates/picture/src/kinds/image.rs`); change both. */
function missingImage(
  ctx: CanvasRenderingContext2D,
  [x, y, w, h]: readonly [number, number, number, number],
  scale: number
) {
  ctx.save();
  ctx.fillStyle = '#f4f4f4';
  ctx.fillRect(x, y, w, h);
  ctx.strokeStyle = 'rgba(0, 0, 0, 0.12)';
  ctx.lineWidth = scale;
  ctx.strokeRect(x + scale / 2, y + scale / 2, w - scale, h - scale);
  ctx.fillStyle = '#5c5c5c';
  ctx.font = missingFont(scale);
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(m.drawing_board_image_unavailable(), x + w / 2, y + h / 2, w);
  ctx.restore();
}

/** A copied image pasted on a canvas (in place of BlockSuite's own config):
 * another canvas's image is stored as this one's before its block is added,
 * under the stored id (`BoardBlobSource.pasted`). A board that went away
 * meanwhile, or an image that could not be stored, adds nothing. */
class BoardImageClipboard extends EdgelessClipboardConfig {
  static override readonly key = 'affine:image';

  static override setup(
    di: Parameters<typeof EdgelessClipboardConfig.setup>[0]
  ) {
    di.override(
      EdgelessClipboardConfigIdentifier(BoardImageClipboard.key),
      BoardImageClipboard,
      [StdIdentifier]
    );
  }

  override async createBlock(image: BlockSnapshot) {
    const { xywh, rotate, sourceId, size, width, height, caption } =
      image.props;
    const blobs = this.std.store.blobSync.main;
    if (!(blobs instanceof BoardBlobSource && typeof sourceId === 'string'))
      return null;
    const stored = await blobs.pasted(sourceId);
    if (!(stored && this.surface)) return null;
    return this.crud.addBlock(
      'affine:image',
      {
        caption,
        height,
        rotate,
        size: stored.bytes ?? size,
        sourceId: stored.id,
        width,
        xywh,
      },
      this.surface.model.id
    );
  }
}

/** The picture types BlockSuite's page paste takes as image blocks. */
const PASTED_IMAGE_TYPES = [
  'image/apng',
  'image/avif',
  'image/gif',
  'image/jpeg',
  'image/png',
  'image/svg+xml',
  'image/webp',
];

/** A picture file pasted while something on the canvas is being edited (a
 * note's text) goes through BlockSuite's page paste, whose own adapter adds
 * the block first and stores its file after. On a canvas it is stored first,
 * as every other way in is: its block comes with a file that is stored, or
 * not at all (`imageAdds` gives it the stored id as it lands). */
function storedImagePaste(store: Store): ExtensionType {
  class StoredImagePaste extends ImageAdapter {
    override async toSliceSnapshot({
      file: files,
      pageId,
      workspaceId,
    }: Parameters<ImageAdapter['toSliceSnapshot']>[0]) {
      if (files.length === 0) return null;
      const content: SliceSnapshot['content'] = [];
      for (const file of files)
        content.push({
          children: [],
          flavour: 'affine:image',
          id: nanoid(),
          props: { size: file.size, sourceId: await store.blobSync.set(file) },
          type: 'block',
        });
      return { content, pageId, type: 'slice' as const, workspaceId };
    }
  }
  return {
    setup: (di) => {
      for (const mimeType of PASTED_IMAGE_TYPES)
        di.override(ClipboardAdapterConfigIdentifier(mimeType), () => ({
          adapter: StoredImagePaste,
          mimeType,
          priority: 80,
        }));
    },
  };
}

/** A store over a canvas's room document (roomStore.ts). BlockSuite's own
 * awareness (its selections) stays on this page: the room's carries only the
 * board's presence fields. */
function roomBoardStore(
  doc: Y.Doc,
  blobs: BoardBlobSource,
  storeExtensions: ExtensionType[],
  readonly: boolean
) {
  const awareness = new Awareness(doc);
  const opened = openRoomStore({
    awareness,
    blobs: { main: blobs },
    doc,
    id: 'board',
    readonly,
    storeExtensions,
  });
  return {
    close: () => {
      opened.dispose();
      awareness.destroy();
    },
    store: opened.store,
  };
}

/** A store on an in-memory board, opened from a saved answer when there is one. */
function memoryBoardStore(
  saved: Uint8Array | null,
  blobs: BoardBlobSource,
  storeExtensions: ExtensionType[]
) {
  const workspace = new TestWorkspace({ blobSources: { main: blobs } });
  workspace.storeExtensions = storeExtensions;
  workspace.meta.initialize();
  const store = workspace.createDoc('board').getStore();
  if (saved) {
    Y.applyUpdate(store.spaceDoc, saved);
    store.load();
  } else {
    store.load(() => {
      const page = store.addBlock('affine:page', { title: new Text() });
      store.addBlock('affine:surface', {}, page);
    });
  }
  return { close: null, store };
}

/** BlockSuite's edgeless editor on an in-memory board, opened from a saved answer when
 * there is one, or on a canvas's room document (`room`). */
export function mountDrawingBoard(
  container: HTMLElement,
  options: DrawingBoardOptions
) {
  const saved = options.saved
    ? fromBase64(options.saved)
    : options.question
      ? questionCopy(fromBase64(options.question.board))
      : null;
  // A question's board that doesn't check out is refused here. A canvas opens with
  // what doesn't fit drawn as placeholders (boardUnknown.ts).
  const misfits = saved ? checkSavedBoard(saved, options.board).misfits : [];
  if (misfits.length)
    console.warn('drawing board: shown as placeholders', misfits);
  // A view-only board mounts without tools for good; an editor's has them, and
  // takes no edits while it is locked.
  const tools = !options.readOnly;
  let readOnly = !tools || !!options.locked;
  const blobs = new BoardBlobSource(options.images);
  blobs.readonly = readOnly;
  const storeExtensions = [
    ...stores.get('store'),
    ...unknownStore(options.board),
    formulaDelta,
  ];
  const { close: closeStore, store } = options.room
    ? roomBoardStore(options.room.doc, blobs, storeExtensions, readOnly)
    : memoryBoardStore(saved, blobs, storeExtensions);
  store.resetHistory();
  store.readonly = readOnly;
  // Its person's own changes to notes, a first note's creation too, count as
  // editing for the note's size (vendor/blocksuite local change 75).
  openNoteSizes(store);
  const unwatchFormulas = watchInlineFormulas(
    store.spaceDoc.getMap<unknown>('blocks')
  );
  const { onChange } = options;
  if (onChange) store.spaceDoc.on('update', onChange);
  // The blocks naming a picture file, by their catalog rows (serverDrawn.ts).
  const pictureCount = () =>
    COUNTED_KINDS.reduce(
      (count, kind) => count + store.getModelsByFlavour(kind).length,
      0
    );
  const imageBlocks = () =>
    PICTURE_KINDS.flatMap((kind) =>
      store.getModelsByFlavour(kind)
    ) as ImageBlockModel[];
  // A new image is stored before BlockSuite adds its block (boardBlobs.ts),
  // which lands under BlockSuite's hash of the file: this tab's own block takes
  // the stored id as it lands, which is no step to undo. Another person's block
  // is theirs to place: this tab stores nothing for it and never removes it.
  const imageAdds = store.slots.blockUpdated.subscribe((change) => {
    if (change.type !== 'add' || change.flavour !== 'affine:image') return;
    if (!change.isLocal) return;
    const model = store.getModelById(change.id) as ImageBlockModel | null;
    const to = model?.props.sourceId && blobs.storedAs(model.props.sourceId);
    if (model && to)
      store.withoutTransact(() =>
        store.updateBlock(model, { size: to.bytes, sourceId: to.id })
      );
  });
  // A film card this tab adds, placed or pasted.
  const filmAdds = store.slots.blockUpdated.subscribe((change) => {
    if (change.type !== 'add' || change.flavour !== MATERIAL_FLAVOUR) return;
    if (!change.isLocal) return;
    const model = store.getModelById(change.id) as MaterialBlockModel | null;
    if (model?.props.kind === 'film')
      options.workspace?.linkFilm(model.props.materialId);
  });
  const drawn = [
    ...formulaExtensions,
    ...planeExtensions,
    ...chartExtensions,
    ...solidExtensions,
    ...statisticsExtensions,
    ...unknownViews,
    NoFrameOverlay,
  ];
  const std = new BlockStdScope({
    extensions: tools
      ? [
          ...(options.board === 'workspace'
            ? [
                ...workspaceViews.get('edgeless'),
                ...pictureViews,
                ...cardViews,
                BoardImageClipboard,
                storedImagePaste(store),
                TapPanTool,
              ]
            : views.get('edgeless')),
          shapeButtonTool,
          noteButtonTool,
          ...sheetTools(options.board),
          StampTool,
          ...drawn,
          boardMathPaste,
          noLatexMarkdown,
          ...boardToolbar,
        ]
      : [
          ...(options.board === 'workspace'
            ? [
                ...readOnlyWorkspaceViews.get('edgeless'),
                ...pictureViews,
                ...cardViews,
                TapPanTool,
              ]
            : readOnlyViews.get('edgeless')),
          ...drawn,
        ],
    store,
  });
  // An image whose read was refused while the board is open loses its
  // picture and asks its file again, refused now too, so it draws as missing
  // (boardBlobs.ts `onLost`). BlockSuite keeps the last URL when a file comes
  // back empty, so it is taken off here first.
  blobs.onLost = (key) => {
    for (const model of imageBlocks()) {
      if (model.props.sourceId !== key) continue;
      const block = std.view.getBlock(model.id) as {
        refreshData?: () => void;
        resourceController?: {
          blobUrl$: { peek(): string | null; value: string | null };
        };
      } | null;
      const shown = block?.resourceController?.blobUrl$;
      const url = shown?.peek();
      if (shown && url) {
        shown.value = null;
        URL.revokeObjectURL(url);
      }
      block?.refreshData?.();
    }
  };
  const author =
    tools &&
    !options.answering &&
    (options.board === 'workspace' || !!options.serverDrawn);
  markBoard(
    std,
    options.board,
    !options.images?.none,
    !!options.serverDrawn,
    author && !!options.openStatistics
  );
  if (options.workspace) lendWorkspace(std, options.workspace);
  // The board is one element of its own in the container, which goes with it:
  // whatever else its page keeps there (a loader, its cards) is never touched.
  // It goes in first, so a loader still there for a moment never has it laid
  // out lower than it will stand (BlockSuite keeps the place it measured).
  // What BlockSuite draws in it ends at `drawnEnd`; what goes in after that
  // (the menu, the page's presence layer) is removed by whoever put it there.
  const board = document.createElement('div');
  board.className = 'affine-edgeless-viewport capy-board';
  // The resolved file owns the model. A pasted or replaced block has no
  // independent flag that could drift from its source.
  Object.assign(board, {
    modelLabel: (source: string) =>
      modelFile(blobs.held(source)) ? m.chem_view() : undefined,
  });
  board.addEventListener('capy-model-view', async (event) => {
    const { id, still } = (event as CustomEvent<{ id: string; still: string }>)
      .detail;
    const image = store.getModelById(id) as ImageBlockModel | null;
    const source = image?.props.sourceId;
    const file = source && blobs.held(source);
    if (
      !file ||
      !(await hasModel(file)) ||
      typeof still !== 'string' ||
      !still.startsWith('blob:')
    )
      return;
    const { openModel } = await import('@/features/chemistry/panel');
    if (board.isConnected && image.props.sourceId === source)
      await openModel(pictureModel(file), still);
  });
  const drawnEnd = board.appendChild(document.createComment(''));
  container.prepend(board);
  render(std.render(), board, { renderBefore: drawnEnd });
  // An editor open as the room renames the early edits keeps its Undo and
  // caret (Q38).
  const unfollow = options.room
    ? followTextEditors(board, options.room.doc)
    : null;
  const gfx = std.get(GfxControllerIdentifier);
  const interactivity = std.get(InteractivityIdentifier);
  // A step stores the sizes its selected notes show (an align's), no others.
  selectNoteSizes(store, () => gfx.selection.selectedElements);
  const dropStatistics =
    author && options.openStatistics
      ? bindStatistics(gfx, options.openStatistics)
      : null;
  if (options.openPlane)
    setPlaneOpener(gfx, options.openPlane, !options.answering);
  const unguard = tools
    ? keepToCatalog(store, gfx.surface, options.board)
    : null;
  // The question's parts on a Canvas part's board stay as the teacher left them
  // (questionLock.ts); what is left is the board's own.
  const question = options.board === 'question';
  const own = (model: GfxModel) => !(question && isQuestionPart(model));
  // Look around over a solid the board shows but won't edit (Epo 2026-12-05, K1).
  const unwatchSolids = watchLookAround(gfx, board);
  const unguardQuestion =
    tools && question && holdsQuestion(store.spaceDoc)
      ? guardQuestion(std, gfx, board, options.question?.tip)
      : null;
  // Top right, left of any Done the page puts there: undo, redo and zoom, so the
  // bottom row holds only the toolbar (Epo 2026-11-08). A teacher's has zoom only.
  const zoomTo = (zoom: number) =>
    gfx.viewport.smoothZoom(Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, zoom)));
  // The room's size and cap (`setRoomSize`: the tab's own measure of its
  // document and every update since, an upper bound that deletions may leave
  // high, so whatever refuses an add and the menu as it opens check it first,
  // `boardFull.ts`): the menu's last row from 75% of the cap
  // (`BOARD_SIZE_SHOWN`, Epo 2026-11-18, 2B), and from the cap less the room's
  // margin (`BOARD_OFFLINE_MARGIN`, online too: client-limits A) the board
  // takes only removals and the row says so in the error colour.
  let roomSize: { bytes: number; max: number } | null = null;
  const fullAt = (size: { bytes: number; max: number } | null) =>
    !!size && size.bytes >= size.max - BOARD_OFFLINE_MARGIN;
  const sizeNote = () => {
    if (!roomSize || roomSize.bytes < roomSize.max * BOARD_SIZE_SHOWN) return;
    const text = m.editor_stats_size({
      current: contentSizeKilobytes(roomSize.bytes).toLocaleString(),
      max: contentSizeKilobytes(roomSize.max).toLocaleString(),
    });
    const full = fullAt(roomSize);
    return {
      error: full,
      text: full ? `${text} · ${m.editor_limit_remove_only()}` : text,
    };
  };
  const menu = new BoardMenu(() => ({
    entries: [
      ...(readOnly
        ? []
        : [
            {
              disabled: !store.canUndo,
              icon: Undo03Icon,
              keepsOpen: true,
              label: m.drawing_board_undo(),
              run: () => store.undo(),
            },
            {
              disabled: !store.canRedo,
              icon: Redo03Icon,
              keepsOpen: true,
              label: m.drawing_board_redo(),
              run: () => store.redo(),
            },
          ]),
      { label: m.drawing_board_fit_to_screen(), run: () => gfx.fitToScreen() },
      ...(!readOnly && options.onCopyCanvas
        ? [
            {
              label: m.canvas_copy_open(),
              run: options.onCopyCanvas,
            },
          ]
        : []),
      // Kept on a read-only board, as Office keeps Download.
      {
        disabled: !gfx.gfxElements.length,
        icon: Download01Icon,
        label: m.drawing_board_download_image(),
        run: () => void downloadImage(),
      },
      // Everything on the canvas goes in one undo step (Epo 2026-11-13).
      ...(readOnly
        ? []
        : [
            {
              disabled: !gfx.gfxElements.some(own),
              icon: Delete02Icon,
              label: m.drawing_board_clear_all(),
              run: () => {
                const crud = gfx.std.get(EdgelessCRUDIdentifier);
                gfx.selection.clear();
                store.captureSync();
                for (const element of gfx.gfxElements.filter(own))
                  crud.removeElement(element.id);
                store.captureSync();
              },
            },
          ]),
    ],
    note: sizeNote(),
    zoom: {
      in: () => zoomTo(gfx.viewport.zoom + ZOOM_STEP),
      out: () => zoomTo(gfx.viewport.zoom - ZOOM_STEP),
      percent: { reset: () => zoomTo(1), value: () => gfx.viewport.zoom },
    },
  }));
  // The size row it shows is checked as it opens.
  menu.opening = () => checkBoardSize(store);
  // A canvas near its room's cap (`fullAt`) takes only edits that remove
  // content: select, the eraser, delete and moving stay; a tool that adds, a
  // paste, a drop, ⌘D and Duplicate (`duplicates`), an Alt-drag's copy, a
  // group, a mind map's Tab or Enter child, a shape's auto-complete +, a
  // double click's note or label, a piece, a picture, a link or quiz card, an
  // image and a formula are refused with the cap's line (boardFull.ts), and so
  // is a write of several elements whose stubs would pass the cap (below).
  // Typing in what is there and Undo are not stopped; a refusal by the room
  // still goes to the copy-only recovery.
  let full = false;
  const ADDS_NOTHING = new Set([
    DefaultTool.toolName,
    'eraser',
    PanTool.toolName,
    TapPanTool.toolName,
  ]);
  /** A tool that adds, picked while gated: back to select with the cap's
   * line, the size checked first (`boardFull.ts`). */
  const refuseTool = () => {
    if (
      !ADDS_NOTHING.has(gfx.tool.currentToolName$.peek()) &&
      refusesAdds(store)
    )
      gfx.tool.setTool(DefaultTool);
  };
  // A press on the canvas with a tool that adds, while gated, is refused the
  // same way; the gate coming on under a tool leaves it until the next press.
  gatePresses(
    store,
    gfx.tool.get(DefaultTool),
    () => !(readOnly || ADDS_NOTHING.has(gfx.tool.currentToolName$.peek())),
    ({ x, y }) => !!gfx.getElementByPoint(...gfx.viewport.toModelCoord(x, y)),
    () => gfx.tool.setTool(DefaultTool)
  );
  /** A mind map's node alone is selected: Tab and Enter add its child or
   * sibling. */
  const onMindmapNode = () => {
    const { selectedElements, editing } = gfx.selection;
    return (
      !editing &&
      selectedElements.length === 1 &&
      selectedElements[0].group instanceof MindmapElementModel
    );
  };
  const refuseAdd = (event: Event) => {
    if (!full || readOnly) return;
    const adds =
      event.type === 'paste' ||
      event.type === 'drop' ||
      (event instanceof KeyboardEvent &&
        (((event.metaKey || event.ctrlKey) &&
          event.key.toLowerCase() === 'd') ||
          ((event.key === 'Tab' || event.key === 'Enter') &&
            onMindmapNode()))) ||
      (event instanceof PointerEvent &&
        (event.altKey ||
          event
            .composedPath()
            .some(
              (target) =>
                target instanceof Element &&
                target.localName === 'edgeless-auto-complete'
            )));
    if (!(adds && refusesAdds(store))) return;
    event.preventDefault();
    event.stopPropagation();
  };
  for (const type of ['paste', 'drop', 'keydown', 'pointerdown'])
    board.addEventListener(type, refuseAdd, true);
  // A gesture writing several elements on a full board goes only when the
  // stubs it leaves fit under the cap (boardGates.ts).
  const ungateWrites = gateBoardWrites(board, std);
  // The stylesheet shows the eraser's ring while it's the tool.
  const unwatchTool = gfx.tool.currentToolName$.subscribe((name) => {
    board.dataset.tool = name;
    if (full) queueMicrotask(refuseTool);
  });
  // The ☰ and, just left of it, the page's save status (`statusSlot`, empty
  // without a room).
  const chrome = document.createElement('div');
  chrome.className = 'capy-board-menu';
  const statusSlot = document.createElement('div');
  statusSlot.className = 'capy-board-status';
  chrome.append(statusSlot, menu.element);
  board.append(chrome);
  // Images going up: only a board that stores them at once (a canvas).
  const uploads = options.images?.store
    ? new BoardUploads(gfx, () => readOnly)
    : null;
  if (uploads) {
    boardUploads.set(std, uploads);
    blobs.onProgress = (file, percent) => uploads.progress(file, percent);
    chrome.before(uploads.element);
  }
  // A canvas that takes no edits selects and copies; an answer shown to its
  // teacher pans and zooms only.
  const copying =
    options.board === 'workspace'
      ? readOnlyCopy(gfx, board, () => readOnly)
      : null;
  if (copying) chrome.before(copying.bar);
  /** The tool a board that takes no edits starts on: a canvas's selects
   * (by a finger's tap on a touch screen), anything else's pans, as
   * BlockSuite's root picks when it mounts. */
  const readingTool = () => {
    if (!copying) gfx.tool.setTool(PanTool, { panning: true });
    else if (matchMedia('(pointer: coarse)').matches)
      gfx.tool.setTool(TapPanTool);
    else gfx.tool.setTool(DefaultTool);
  };
  const historyUpdates = store
    .get(HistoryExtension)
    .onUpdated.subscribe(() => menu.open && menu.draw());
  const zoomUpdates = gfx.viewport.viewportUpdated.subscribe(
    () => menu.open && menu.draw()
  );
  // The slots' keys (their tooltips show them): a card in the view's middle. Off while
  // typing anywhere, while a card is open (it takes the keys), and out of sight.
  const slotKeys = (event: KeyboardEvent) => {
    if (readOnly || full || event.metaKey || event.ctrlKey || event.altKey)
      return;
    if (!board.checkVisibility() || board.hasAttribute('data-editor-open'))
      return;
    const [target] = event.composedPath();
    if (target instanceof Element && target.closest(TYPING)) return;
    const centre: Vec = [gfx.viewport.centerX, gfx.viewport.centerY];
    const piece = {
      KeyB: event.shiftKey ? 'pie' : 'bar',
      KeyG: event.shiftKey ? 'polar' : 'cart',
    }[event.code] as 'pie' | 'bar' | 'polar' | 'cart' | undefined;
    if (piece) placePiece(gfx, piece, centre);
    else if (event.code === 'KeyM' && !event.shiftKey) openBlankFormula(gfx);
    else return;
    event.preventDefault();
    event.stopPropagation();
  };
  document.addEventListener('keydown', slotKeys);
  const unwatchEditor = options.onEditor
    ? watchBoardEditor(gfx, options.onEditor)
    : null;
  // A double click on empty canvas: a canvas text label on an answer board, with
  // its maths symbol row and fonts; an inline note on the workspace canvas, which
  // takes links, lists and bold (Epo 2026-11-13; local change 59).
  store.get(FeatureFlagService).setFlag('enable_edgeless_text', false);
  store
    .get(FeatureFlagService)
    .setFlag('enable_dblclick_note', options.board === 'workspace');
  store.get(FeatureFlagService).setFlag('enable_note_menu_media', false);
  outlineNewShapes(gfx);
  // The canvas draws in the app's light or dark (the dark class ThemeProvider sets).
  const root = document.documentElement;
  const theme$ = std.get(ThemeProvider).app$;
  const followTheme = () => {
    theme$.value = root.classList.contains('dark')
      ? ColorScheme.Dark
      : ColorScheme.Light;
  };
  followTheme();
  const themeWatch = new MutationObserver(followTheme);
  themeWatch.observe(root, { attributeFilter: ['class'] });
  // Canvas labels measure and draw in the stylesheet's faces, which load when first
  // used: the canvas draws a fallback until then, so it is measured and drawn again
  // once one has.
  const redrawOnFont = remeasureOnFonts(() => surfaceOf(gfx)?.refresh());
  document.fonts.addEventListener('loadingdone', redrawOnFont);
  void document.fonts.load('24px "blocksuite:surface:Inter"');
  const symbols = tools ? mountSymbolRow(gfx) : null;
  if (symbols) board.append(symbols.element);
  const unwatchLinks = watchNoteLinks(gfx, board);
  // A card's toolbar reads who may edit it, which the page learns after the card
  // is selected: the selection is set again so its toolbar follows (Edit appears).
  const unwatchCards = onCardState(() => {
    const { selection } = gfx;
    const elements = [...selection.selectedIds];
    if (elements.length !== 1 || selection.editing) return;
    if (store.getBlock(elements[0])?.flavour !== MATERIAL_FLAVOUR) return;
    selection.clear();
    selection.set({ editing: false, elements });
  });

  // A preset being sized shows on this layer, under the strokes and outside the
  // document. It moves with the board.
  const layer = document.createElement('div');
  layer.style.cssText =
    'position:absolute;pointer-events:none;width:1px;height:1px;transform-origin:0 0';
  const preview = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  preview.style.cssText =
    'position:absolute;left:0;top:0;width:1px;height:1px;overflow:visible';
  layer.append(preview);
  setBoardPreview(gfx, preview);
  const place = () => {
    const [left, top] = gfx.viewport.toViewCoord(0, 0);
    layer.style.left = `${left}px`;
    layer.style.top = `${top}px`;
    layer.style.transform = `scale(${gfx.viewport.zoom})`;
    area?.zoom(gfx.viewport.zoom);
  };
  const area =
    tools && options.answerArea
      ? mountAnswerArea({
          board,
          gfx,
          label: options.answerArea.label,
          layer,
          movable: !!options.answerArea.movable,
          store,
          under: preview,
        })
      : null;
  const subscription = gfx.viewport.viewportUpdated.subscribe(place);
  const everything = () => {
    const elements = gfx.layer.canvasElements;
    const blocks = gfx.layer.blocks;
    return (
      getCommonBound([...elements, ...blocks]) ?? new Bound(0, 0, 820, 520)
    );
  };
  /** What a picture draws, in board units: a question board's answer area
   * exactly (Epo 2026-11-23), a workspace canvas everything with an 8-unit
   * margin. */
  const framing = () => {
    if (question) return storedArea(store);
    const all = everything();
    return new Bound(all.x - 8, all.y - 8, all.w + 16, all.h + 16);
  };
  let room = options.fitPadding;
  let fitted = false;
  /** The first view: the answer area and what's drawn, or everything. */
  const fitView = () => {
    const drawn = getCommonBound([
      ...gfx.layer.canvasElements,
      ...gfx.layer.blocks,
    ]);
    gfx.viewport.setViewportByBound(
      area
        ? (getCommonBound([area.bound(), ...(drawn ? [drawn] : [])]) ??
            area.bound())
        : everything(),
      room ??
        (gfx.viewport.width < PHONE_WIDTH
          ? [64, 12, 96, 12]
          : [90, 40, 130, 40])
    );
    // Never opened larger than life: a small drawing (one note) fitted to the
    // screen came up at 200% and more (Epo 2026-11-13).
    if (gfx.viewport.zoom > 1) gfx.viewport.setZoom(1);
    place();
    fitted = true;
  };
  /** Whether anything on the board lies inside `view` on this screen. */
  const shows = ({ centre: [x, y], zoom }: BoardView) => {
    const { height, width } = gfx.viewport;
    const seen = new Bound(
      x - width / zoom / 2,
      y - height / zoom / 2,
      width / zoom,
      height / zoom
    );
    return [...gfx.layer.canvasElements, ...gfx.layer.blocks].some((item) =>
      item.elementBound.isOverlapWithBound(seen)
    );
  };
  // Resolved once the board first shows, its first view set.
  let shown!: () => void;
  const ready = new Promise<void>((resolve) => {
    shown = resolve;
  });
  let frame = requestAnimationFrame(function mountLayer() {
    const background = container.querySelector('.edgeless-background');
    if (!background || !gfx.viewport.width) {
      frame = requestAnimationFrame(mountLayer);
      return;
    }
    background.prepend(layer);
    if (readOnly && copying) readingTool();
    if (options.plane && !saved) {
      addPlane(
        gfx,
        new Bound(0, 0, FIRST_PLANE.w, FIRST_PLANE.h),
        FIRST_PLANE.ppu,
        false
      );
      store.resetHistory();
    }
    const { kept, view } = options;
    const opening = view ?? (kept && shows(kept) ? kept : undefined);
    if (opening) {
      gfx.viewport.setViewport(opening.zoom, opening.centre);
      place();
      fitted = true;
    } else fitView();
    shown();
  });

  /** A pasted image from its file, none when it cannot load or decode; a note card by
   * html2canvas, as it's DOM, less an empty inline formula (`leftOutOfCopy`). */
  const blockImage = async (block: GfxBlockElementModel) => {
    if (block instanceof ImageBlockModel) {
      const { sourceId } = block.props;
      const blob =
        sourceId && (await store.blobSync.get(sourceId).catch(() => null));
      return blob ? decodePicture(blob) : null;
    }
    const view = std.view.getBlock(block.id);
    if (!view) return null;
    // Drawn in the palette toImage just switched to.
    await view.updateComplete;
    // A note out of view is BlockSuite's idle block: hidden with no size, which
    // html2canvas draws as nothing at all. It's shown for the capture only.
    const idle =
      isGfxBlockComponent(view) && view.transformState$.value === 'idle';
    if (idle) view.transformState$.value = 'active';
    try {
      return await std.get(ExportManager)._html2canvas(view, {
        ignoreElements: leftOutOfCopy,
      });
    } finally {
      if (idle) view.transformState$.value = 'idle';
    }
  };

  const endWaits = (sizes: 'save' | 'drop') => {
    interactivity.endNudge(sizes);
    closeNoteSizes(store, sizes);
  };

  // An open plane writes its view on closing, and nothing else is in progress.
  const finishPlot = () => {
    closeBoardEditor(gfx);
    gfx.tool.setTool(DefaultTool);
  };

  /** The board drawn layer by layer on white, framed as `framing` says: a
   * question board's answer area exactly, what crosses its edge cut there. A
   * download's longest side is at most DOWNLOAD_SIDE_MAX pixels, the marking
   * image's IMAGE_SIDE_MAX, which fades the question's parts. In both, an
   * image whose file cannot load is a box saying so (Q43, Epo 2026-12-10). */
  const drawImage = async (use: 'download' | 'marking') => {
    await formulasDrawn(gfx);
    await inlineFormulasDrawn(board);
    // Every face the board shows has loaded (one opened a moment ago, a
    // script's subset loading at its first letter): one still loading draws
    // the fallback's, and the picture differs from the server's. A load
    // measures text again (`remeasureOnFonts`) before this goes on.
    await document.fonts.ready;
    const renderer = surfaceOf(gfx)?.renderer;
    if (!(renderer instanceof CanvasRenderer))
      throw new Error('drawing board: no canvas renderer');
    const bound = framing();
    const side = use === 'download' ? DOWNLOAD_SIDE_MAX : IMAGE_SIDE_MAX;
    const scale = Math.min(2, side / Math.max(bound.w, bound.h));
    const width = Math.round(bound.w * scale);
    const height = Math.round(bound.h * scale);
    // Only what reaches into the frame is drawn: a note outside it is never
    // captured.
    const seen = (item: GfxModel) =>
      item.elementBound.isOverlapWithBound(bound);
    const sheet = () => {
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('drawing board: no 2d canvas');
      return { canvas, ctx };
    };
    /** What `draws` takes, layer by layer onto `ctx`, so what's covered on the
     * screen is covered here. BlockSuite's export draws every note under every
     * stroke, at the device's scale. */
    const drawLayers = async (
      ctx: CanvasRenderingContext2D,
      draws: (item: GfxModel) => boolean
    ) => {
      for (const layer of gfx.layer.layers) {
        if (layer.type === 'canvas') {
          const elements = layer.elements.filter(
            (element) => draws(element) && seen(element)
          );
          if (!elements.length) continue;
          ctx.drawImage(
            // Card paper opaque, as previews draw it (cardPaper).
            asImage(() =>
              renderer.getCanvasByBound(
                bound,
                elements,
                undefined,
                false,
                false,
                scale
              )
            ),
            0,
            0,
            width,
            height
          );
          continue;
        }
        for (const block of layer.elements) {
          if (!(draws(block) && seen(block) && inPicture(block))) continue;
          const { h, w, x, y } = Bound.deserialize(block.xywh);
          const place = [
            (x - bound.x) * scale,
            (y - bound.y) * scale,
            w * scale,
            h * scale,
          ] as const;
          const image = await blockImage(block);
          if (image) {
            ctx.drawImage(image, ...place);
            if (image instanceof ImageBitmap) image.close();
          } else if (block instanceof ImageBlockModel) {
            // Its face may not be loaded where nothing on the page uses it.
            await document.fonts.load(missingFont(scale)).catch(() => []);
            missingImage(ctx, place, scale);
          }
        }
      }
    };
    const { canvas: output, ctx } = sheet();
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, width, height);
    const part = (item: GfxModel) => !own(item);
    if (
      use === 'marking' &&
      gfx.gfxElements.some((item) => part(item) && seen(item))
    ) {
      // The question's parts faded together, then the student's work over them.
      const parts = sheet();
      await drawLayers(parts.ctx, part);
      ctx.globalAlpha = QUESTION_FADE;
      ctx.drawImage(parts.canvas, 0, 0);
      ctx.globalAlpha = 1;
      await drawLayers(ctx, own);
    } else await drawLayers(ctx, () => true);
    const png = await new Promise<Blob | null>((resolve) =>
      output.toBlob(resolve, 'image/png')
    );
    if (!png) throw new Error('drawing board: no image');
    return png;
  };

  /** Drawn in the light palette, whatever the app's theme. */
  const lightImage = async (use: 'download' | 'marking') => {
    root.dataset.boardLight = '';
    theme$.value = ColorScheme.Light;
    try {
      return await drawImage(use);
    } finally {
      delete root.dataset.boardLight;
      followTheme();
    }
  };

  /** The downloaded file's name: the board's title, with what a file name
   * cannot hold taken out; `canvas` or `drawing` without one. */
  const imageName = () =>
    options
      .title?.()
      .replace(/[\\/:*?"<>|]/g, '')
      .trim() || (options.board === 'workspace' ? 'canvas' : 'drawing');

  /** The menu's Download as image: the board as a PNG, framed as the marking
   * image is, read-only too. A board that cannot be drawn says so. */
  const downloadImage = async () => {
    if (!readOnly) finishPlot();
    try {
      downloadBlob(await lightImage('download'), `${imageName()}.png`);
    } catch (error) {
      console.error(error);
      userToast({ title: m.drawing_board_download_failed(), variant: 'error' });
    }
  };

  return {
    /** One undo step, including notes, imported images and connections. */
    addCopy: (
      copy: import('./canvasCopy').CanvasCopy,
      files: Map<string, Blob>
    ) => {
      if (!options.onCopyCanvas || readOnly) return;
      finishPlot();
      const update = copy.trial(store.spaceDoc, gfx.layer.generateIndex());
      blobs.holdCopies(files);
      gfx.selection.clear();
      store.captureSync();
      store.transact(() => Y.applyUpdate(store.spaceDoc, update));
      store.captureSync();
    },
    /** Leaves the open plane or chart, writing it as Done does. */
    closeEditor: () => closeBoardEditor(gfx),
    /** Saves a note's size waiting on a pause in typing and an arrow key's
     * nudge under way, or drops them when the room lost, refused or replaced
     * the board, and stops every wait: nothing more is measured or written
     * (local changes 75 and 101). For a host whose last write, or whose
     * document's end, comes before `unmount`. */
    closeNoteSizes: endWaits,
    /** The first view again, with this room around it: a board mounted ahead, shown
     * at the screen's width then (a tablet turned since). Before the first view, it
     * only sets that view's room. */
    fit: (padding: [number, number, number, number]) => {
      room = padding;
      if (fitted) fitView();
    },
    /** Whether the board holds `id`, a card or anything else drawn. */
    has: (id: string) => !!gfx.getElementById(id),
    /** The board as a PNG, as Download as image draws it: a question board's
     * answer area. */
    image: () => lightImage('download'),
    /** The same with every file the board can get, asking for the ones it
     * doesn't hold yet (a stored drawing's, not shown so far): what Done sends.
     * An image whose file is nowhere, or failed to load, is left out: the
     * board keeps it, shown as missing (Epo 2026-12-10). */
    imageFiles: async () => {
      const ids = [
        ...new Set(imageBlocks().flatMap(({ props }) => props.sourceId ?? [])),
      ];
      const files = await Promise.all(
        ids.map((id) => blobs.get(id).catch(() => null))
      );
      return ids.flatMap((id, i) => {
        const file = files[i];
        return file ? [{ file, id }] : [];
      });
    },
    /** The images on the board now, each id once, with the file the board holds
     * for it (none: stored elsewhere and not shown yet). */
    images: () =>
      [
        ...new Set(imageBlocks().flatMap(({ props }) => props.sourceId ?? [])),
      ].map((id) => ({ file: blobs.held(id), id })),
    /** `toImage`'s picture as PNG, before the compressor: the picture crate's
     * references (/dev/drawing, `gen:picture-references`). */
    markingImage: () => lightImage('marking'),
    /** Opens the full-board editor of the plane, chart or solid card `id`, or
     * a shape's marks: false when the board has no such card (or opens nothing
     * for editing). */
    openEditor: (id: string) => {
      const element = gfx.getElementById(id);
      if (element instanceof PlaneElementModel) openPlane(gfx, element);
      else if (element instanceof ChartElementModel) openChart(gfx, element);
      else if (element instanceof StatisticsElementModel)
        return editStatistics(gfx, element);
      else if (element instanceof SolidElementModel) openSolid(gfx, element);
      else if (element instanceof ShapeElementModel && marksOpenOn(element))
        openShapeMarks(gfx, element);
      else return false;
      // A plane's editor or a shape's marks (the page's, `.capy-graph-editor`),
      // a chart's or a solid's.
      return !!board.querySelector('.capy-graph-editor, .capy-plane-editor');
    },
    /** Whether anything on a question board but the question's own parts lies
     * wholly or partly outside its answer area, which is all its pictures draw:
     * Done asks first (Keep drawing, Done anyway). */
    outside: () =>
      anyOutside(storedArea(store), [
        ...gfx.layer.canvasElements.filter(own),
        ...gfx.layer.blocks.filter(own),
      ]),
    /** How many of the board's PICTURES_MAX it holds: its blocks whose rows
     * count, two showing one file counted twice (serverDrawn.ts, Epo
     * 2026-12-11). */
    pictureCount,
    prepareCopy: async (
      snapshot: import('@/api/types').CanvasSnapshotBody,
      sample: boolean
    ) => {
      const { prepareCanvasCopy } = await import('./canvasCopy');
      return prepareCanvasCopy(fromBase64(snapshot.state), {
        assets: snapshot.ownImageAssetIds,
        formulas: inlineFormulas,
        pictures: pictureCount(),
        sample,
      });
    },
    /** What a canvas's presence reads of the board (boardPresenceView.ts): its
     * viewport, selection and text caret, and where others' marks go. */
    presence: boardPresenceView(std, gfx, board, uploads),
    /** Out of sight but kept mounted: an open card closes, nothing stays selected,
     * and the page's keys and pastes no longer reach it. */
    putAway: () => {
      finishPlot();
      gfx.selection.clear();
      std.selection.clear();
      std.event.deactivate();
    },
    /** Resolves once the board first shows (`image` draws it from then). */
    ready,
    /** Redraws the quiz and flashcard cards, and an open Misc panel's list of
     * them, after the workspace's list changes: the board may show before the
     * list has loaded. */
    refreshCards: () => {
      refreshMaterialCards();
      refreshMiscLists();
    },
    /** Why Done refuses a board the server may draw, the question's own
     * parts left out, as the toast says it (serverDrawn.ts `refusal`): the
     * first character its picture cannot draw, as the server refuses an
     * agent's (`picture::refused`), or the first inline formula the formula
     * card would refuse; null when it holds neither. */
    refused: () =>
      refusal(
        boardItems(
          {
            blocks: gfx.layer.blocks.filter(own),
            elements: gfx.layer.canvasElements.filter(own),
          },
          store.spaceDoc.getMap<unknown>('blocks'),
          inlineFormulas
        )
      ),
    /** Brings `id` into view when it is out of it, so a card's runner mounts. */
    reveal: (id: string) => {
      const element = gfx.getElementById(id);
      if (!(element && 'elementBound' in element)) return;
      const bound = element.elementBound;
      if (!gfx.viewport.viewportBounds.contains(bound))
        gfx.viewport.setCenter(bound.center[0], bound.center[1]);
    },
    /** The board to store, with no undo history and rounded (savedCopy),
     * and its size as the cap counts it: its board JSON's (Epo 2026-12-12),
     * what the server keeps. */
    save: () => {
      finishPlot();
      interactivity.endNudge();
      // A note's size waiting on a pause in typing goes in (local change 75).
      saveNoteSizes(store);
      const update = savedCopy(store.spaceDoc, options.board);
      return {
        bytes: boardJsonBytes(boardToJson(update)),
        doc: toBase64(update),
      };
    },
    /** Stops an editor's board taking edits, or lets it take them again, in
     * place: its view, its history and its tools stay mounted (a room that is
     * sending stored steps, offline past its bound, outdated or lost). An open
     * plane or chart is written as Done does, and an arrow key's nudge where it
     * stands, before the board stops. A
     * view-only board (`readOnly`) has no tools to give back and stays as it
     * is. */
    setLocked: (locked: boolean) => {
      if (!tools || locked === readOnly) return;
      if (locked) {
        // Before a note's editing ends (the tool change, the selection's
        // clear) and saves its waiting size into a room just lost or refused
        // (local change 75).
        dropNoteSizes(store);
        finishPlot();
        interactivity.endNudge();
        gfx.selection.clear();
      }
      readOnly = locked;
      blobs.readonly = locked;
      store.readonly = locked;
      // Nothing measures a note again by itself: a size the lock dropped
      // would stay unwritten (local change 75).
      if (!locked) measureNoteSizesAgain(store);
      if (locked) readingTool();
      else gfx.tool.setTool(DefaultTool);
      if (menu.open) menu.draw();
      uploads?.changed();
      copying?.draw();
    },
    /** The room's size against its cap, shown in the menu from 75%, and its
     * hold on it (`boardFull.ts`); null (no room) shows none. */
    setRoomSize: (
      size: { bytes: number; max: number } | null,
      sizer?: BoardSizer
    ) => {
      setBoardSizer(store, sizer ?? null);
      // Called on every update of the room: only a change of what the board
      // shows or takes does any work.
      const before = menu.open ? JSON.stringify(sizeNote()) : '';
      roomSize = size;
      if (menu.open && JSON.stringify(sizeNote()) !== before) menu.draw();
      if (fullAt(size) === full) return;
      full = !full;
      setBoardFull(store, full);
      board.toggleAttribute('data-full', full);
      store
        .get(FeatureFlagService)
        .setFlag(
          'enable_dblclick_note',
          options.board === 'workspace' && !full
        );
    },
    /** The board as it is, leaving a tool in use alone; a note's size waiting
     * on a pause in typing goes in, and an arrow key's nudge under way. */
    snapshot: () => {
      interactivity.endNudge();
      saveNoteSizes(store);
      return toBase64(Y.encodeStateAsUpdate(store.spaceDoc));
    },
    /** What is on the board, the question's parts left out (`blocks`, `canvas`:
     * none is an empty answer), and the whole document's size. */
    stats: () => ({
      blocks: gfx.layer.blocks.filter(own).map((block) => block.flavour),
      bytes: Y.encodeStateAsUpdate(store.spaceDoc).byteLength,
      canvas: gfx.layer.canvasElements
        .filter(own)
        .map((element) => element.type),
      marks: planeMarks(gfx),
    }),
    /** Just left of the ☰ in the board's chrome, for the page's save status:
     * taking no room while empty. */
    statusSlot,
    /** The canvas as it stands, for marking, through the shared image compressor:
     * every card with the view it was left at, and what's drawn over and around
     * them, inside a question board's answer area. A question's parts in an
     * answer are faded under the student's work. */
    toImage: async () => {
      if (!readOnly) finishPlot();
      // Marked on white in the light palette, whatever the app's theme.
      const png = await lightImage('marking');
      // The encode runs in the compressor's worker; drawing needs the page.
      // Line art keeps its ink at 0.75: 10-20% smaller than the shared 0.85
      // (Epo 2026-11-06: minimise drawing storage).
      return fitImageOffThread(
        new File([png], 'drawing.png', { type: 'image/png' }),
        IMAGE_BYTES_MAX,
        { quality: 0.75 }
      );
    },
    /** `sizes`: what `closeNoteSizes` saves or drops. */
    unmount: (sizes: 'save' | 'drop') => {
      // While `onChange` still hears it.
      endWaits(sizes);
      blobs.close();
      cancelAnimationFrame(frame);
      subscription.unsubscribe();
      historyUpdates.unsubscribe();
      zoomUpdates.unsubscribe();
      unwatchTool();
      unguard?.();
      imageAdds.unsubscribe();
      filmAdds.unsubscribe();
      document.removeEventListener('keydown', slotKeys);
      for (const type of ['paste', 'drop', 'keydown', 'pointerdown'])
        board.removeEventListener(type, refuseAdd, true);
      ungateWrites();
      unwatchEditor?.();
      unfollow?.();
      menu.dispose();
      chrome.remove();
      uploads?.dispose();
      boardUploads.delete(std);
      copying?.dispose();
      if (onChange) store.spaceDoc.off('update', onChange);
      symbols?.unmount();
      area?.dispose();
      unguardQuestion?.();
      unwatchSolids();
      unwatchLinks();
      unwatchCards();
      unwatchFormulas();
      themeWatch.disconnect();
      document.fonts.removeEventListener('loadingdone', redrawOnFont);
      closeBoardEditor(gfx);
      dropStatistics?.();
      forgetFormulas();
      const renderer = surfaceOf(gfx)?.renderer;
      if (renderer) forgetBoard(renderer);
      render(null, board, { renderBefore: drawnEnd });
      board.remove();
      closeStore?.();
    },
    /** Where the board is looked at now (`DrawingBoardOptions.view`); none
     * before its first view. */
    view: (): BoardView | null =>
      fitted
        ? {
            centre: [gfx.viewport.centerX, gfx.viewport.centerY],
            zoom: gfx.viewport.zoom,
          }
        : null,
  };
}
