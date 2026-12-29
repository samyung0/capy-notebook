// What the app's tsconfig sees of ./drawingBoard.ts (see tsconfig.json paths).
/** One the board can link in a card. */
type WorkspaceLink = {
  id: string;
  kind: 'quiz' | 'flashcards' | 'film';
  title: string;
  preview?: import('@/api/types').MaterialPreview;
  /** On the account's page, the workspace it sits in; none when in none. */
  workspace?: { iconId?: string; iconImageUrl?: string; name: string };
};

export type DrawingBoardOptions = {
  /** A question board's answer area: its label; `movable` on the teacher's. */
  answerArea?: { label: string; movable?: boolean };
  board: 'question' | 'workspace';
  /** A Canvas part's question: without `saved`, the board opens as a copy of
   * `board` whose every element and block is part of the question; pressing or
   * hovering such a part shows `tip`. */
  question?: { board: string; tip: string };
  workspace?: {
    /** The account's Canvas page: each tile says its workspace, and New makes one
     * in no workspace. */
    account?: boolean;
    /** Its quizzes and sets, and the films to place: each `undefined` until all
     * of it has loaded. */
    materials: () => WorkspaceLink[] | undefined;
    films: () => WorkspaceLink[] | undefined;
    /** A quiz or set in its editor, a film in the file viewer. */
    open: (materialId: string, kind: 'quiz' | 'flashcards' | 'film') => void;
    create: (
      kind: 'quiz' | 'flashcards'
    ) => Promise<{ id: string; title: string }>;
    /** Links a film this tab put on the canvas into it. */
    linkFilm: (fileId: string) => void;
  };
  fitPadding?: [number, number, number, number];
  /** The board's name now, for the file Download as image saves. */
  title?: () => string;
  images?: import('./boardImages').BoardImages;
  onChange?: () => void;
  onEditor?: (cardId: string | null) => void;
  openStatistics?: import('./useStatisticsEditor').StatisticsOpener;
  openPlane?: import('@/features/graph/planeEditing').PlaneOpener;
  /** A student's answer: its planes offer no measured sizes or lengths. */
  answering?: boolean;
  /** A board the server may draw: its formula cards refuse what its picture
   * can't draw. */
  serverDrawn?: boolean;
  onCopyCanvas?: () => void;
  plane?: boolean;
  readOnly?: boolean;
  locked?: boolean;
  view?: BoardView;
  kept?: BoardView;
  saved?: string;
  room?: { doc: import('yjs').Doc };
};

/** Where a board is looked at: its centre in board units, and its zoom. */
export type BoardView = { centre: [number, number]; zoom: number };

/** A box in board units. */
export type BoardBox = { h: number; w: number; x: number; y: number };
/** A place in a block's text. */
export type BoardTextPoint = { index: number; text: import('yjs').Text };

/** What a canvas's presence reads of its board (./boardPresenceView.ts). */
export type BoardPresenceView = {
  boxOf: (ids: readonly string[]) => BoardBox | null;
  caret: () => { anchor: BoardTextPoint; focus: BoardTextPoint } | null;
  host: HTMLElement;
  onSelection: (listener: () => void) => () => void;
  onUploads: (listener: () => void) => () => void;
  onView: (listener: () => void) => () => void;
  selected: () => string[];
  textBoxes: (
    focus: BoardTextPoint,
    anchor: BoardTextPoint | null
  ) => { caret: BoardBox; range: BoardBox[] } | null;
  toBoard: (clientX: number, clientY: number) => [number, number];
  /** Where the images this tab is storing will land; none while locked. */
  uploads: () => BoardBox[];
  view: () => { left: number; top: number; width: number; zoom: number };
};

export class BoardLoadError extends Error {
  readonly reason: string;
}

export type CanvasCopy = {
  count: number;
  omitted: Map<string, number>;
  images: Map<string, string>;
  trial: (dest: import('yjs').Doc, firstIndex: string) => Uint8Array;
};

export function mountDrawingBoard(
  container: HTMLElement,
  options: DrawingBoardOptions
): {
  prepareCopy: (
    snapshot: import('@/api/types').CanvasSnapshotBody,
    sample: boolean
  ) => Promise<CanvasCopy>;
  addCopy: (copy: CanvasCopy, files: Map<string, Blob>) => void;
  closeEditor: () => void;
  /** A note's waiting size and an arrow key's nudge saved or dropped, every
   * wait stopped, before a host's last write or its document's end. */
  closeNoteSizes: (sizes: 'save' | 'drop') => void;
  fit: (padding: [number, number, number, number]) => void;
  has: (id: string) => boolean;
  /** The board as a PNG, as Download as image draws it: a question board's
   * answer area. */
  image: () => Promise<Blob>;
  openEditor: (id: string) => boolean;
  presence: BoardPresenceView | null;
  reveal: (id: string) => void;
  images: () => { file?: Blob; id: string }[];
  imageFiles: () => Promise<{ file: Blob; id: string }[]>;
  /** Its picture blocks, which its PICTURES_MAX counts. */
  pictureCount: () => number;
  /** `toImage`'s picture as PNG, before the compressor (/dev/drawing). */
  markingImage: () => Promise<Blob>;
  save: () => { bytes: number; doc: string };
  setLocked: (locked: boolean) => void;
  /** The room's size against its cap: the menu's last row from 75% of it, in the
   * error colour at it. null (no room) shows none. `sizer`: the room's check
   * of that size, run before anything acts on it, its note of each press and
   * the size as it stands (`boardFull.ts`). */
  setRoomSize: (
    size: { bytes: number; max: number } | null,
    sizer?: {
      check: () => void;
      pressed: () => void;
      size: () => { bytes: number; max: number } | null;
    }
  ) => void;
  snapshot: () => string;
  /** Resolves once the board first shows (`image` draws it from then). */
  ready: Promise<void>;
  /** Just left of the ☰ in the board's chrome, for the page's save status (a
   * portal); empty, it takes no room. */
  statusSlot: HTMLElement;
  view: () => BoardView | null;
  putAway: () => void;
  refreshCards: () => void;
  /** `blocks` and `canvas` leave the question's parts out. */
  stats: () => {
    blocks: string[];
    bytes: number;
    canvas: string[];
    marks: number;
  };
  /** Whether anything but the question's parts lies wholly or partly outside a
   * question board's answer area. */
  outside: () => boolean;
  /** Why Done refuses the board, the question's parts left out, as its toast
   * says it: a character its picture cannot draw, or an inline formula the
   * formula card would refuse; null when it holds neither. */
  refused: () => Promise<string | null>;
  toImage: () => Promise<File>;
  /** `sizes`: a note's size waiting on a pause is saved, or dropped when the
   * room lost, refused or replaced the board. */
  unmount: (sizes: 'save' | 'drop') => void;
};
