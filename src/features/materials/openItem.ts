import type { Region } from '@/api/types';
import type {
  OfficeCitation,
  OfficeFormat,
} from '@/features/files/officeProtocol';
import { officeHint } from '@/features/files/officeRuntimeConfig';
import {
  isSettingsView,
  type SettingsView,
} from '@/features/workspace/settingsTabs';
import type { MaterialMode } from './modePolicy';

/** What the center content pane is currently showing. A source file or a
 * persisted study material (markdown: mindmap, diagram, quiz, flashcards).
 *
 * `page` is a 1-based page in the open file, set when a chat citation is
 * clicked. It lives in the URL rather than in component state so a cited page
 * survives a reload and can be linked to. `regions` is deliberately transient:
 * regular file navigation and reloads clear the citation highlight. `mode` is
 * an Office or text file's optional mode, overriding the locally saved one; a
 * material has none (Epo 2026-11-04), and an old link's is ignored. */
export type OpenItem =
  | {
      kind: 'file';
      id: string;
      office?: OfficeFormat;
      page?: number;
      regions?: Region[];
      citation?: OfficeCitation;
    }
  /** `target` is a quiz question or flashcard to bring into view; `citation`
   * a chat citation's passage in a note. */
  | {
      kind: 'material';
      id: string;
      target?: string;
      citation?: NoteCitationTarget;
    };

/** A note citation: the blocks it came from, and its text for one without. */
export type NoteCitationTarget = OfficeCitation & {
  blockIds?: string[];
  /** A cut quote's last characters. */
  quoteEnd?: string;
};

/** The page a URL can't name otherwise (Epo 2026-11-14: Files and Chat are
 * pages, no panel state in the URL): Files with nothing open, the chat list
 * (phones; wider it is the Chat page), a chat (the Chat page, or over the open
 * file its window or sheet), the chat over Files with nothing open
 * (`files-chat`), the member's board, and a phone's Dashboard (`dashboard`:
 * its landing is the workspace home, Epo 2026-12-08; wider, no view is the
 * Dashboard). An open file or material is the Files page; the others are
 * routes of their own (`studyRoutes.ts`). */
export type WorkspaceView =
  | 'files'
  | 'files-chat'
  | 'chats'
  | 'chat'
  | 'canvas'
  | 'dashboard';

function isWorkspaceView(value: unknown): value is WorkspaceView {
  return (
    value === 'files' ||
    value === 'files-chat' ||
    value === 'chats' ||
    value === 'chat' ||
    value === 'canvas' ||
    value === 'dashboard'
  );
}

/** URL search params for the open item — mutually exclusive `file` | `material`. */
export type WorkspaceOpenSearch = {
  file?: string;
  office?: OfficeFormat;
  material?: string;
  /** A question or card in the open material, e.g. from a review summary. */
  item?: string;
  page?: number;
  /** A file's: an old material link's is dropped. */
  mode?: MaterialMode;
  /** The open item fills the page, header and side panels hidden. In the URL
   * so the back gesture leaves it. */
  fullscreen?: true;
  view?: WorkspaceView;
  /** The Canvas tab's canvas shown (Epo 2026-11-12: a member has several). */
  c?: string;
  /** What fills the canvas's screen (Epo 2026-11-13): a plane's or chart's
   * editor, or a quiz card's drawing answer (`<card>~<part>`). */
  open?: string;
  /** Make a quiz's dialog while nothing is open: its files, pages or run,
   * over the page it opened from (a workspace page's route), the Dashboard
   * when none. */
  make?: 'files' | 'pages' | 'run';
  /** The file whose pages it shows. */
  quizFile?: string;
  /** The question paper's files and the mark scheme or answer files, comma
   * separated, kept so a reload or Back returns to the same choice. */
  paper?: string;
  answers?: string;
  /** The run its page follows. */
  run?: string;
  /** Workspace settings open at this tab, over whatever the page shows. */
  settings?: SettingsView;
  /** What its search holds. */
  settingsQuery?: string;
  /** One-shot actions from the Get started list, dropped once taken: open the
   * Add file dialog, or a new chat. */
  add?: 'create' | 'upload';
  chat?: 'new';
};

/** A file's last mode here: a material has none, it opens at the highest its
 * reader may have. */
type FileItem = Extract<OpenItem, { kind: 'file' }>;

function documentModeKey(item: FileItem): string {
  return `capy.document.mode.${item.kind}.${item.id}`;
}

export function readDocumentMode(item: FileItem): MaterialMode {
  try {
    return localStorage.getItem(documentModeKey(item)) === 'edit'
      ? 'edit'
      : 'view';
  } catch {
    return 'view';
  }
}

export function saveDocumentMode(item: FileItem, mode: MaterialMode): void {
  try {
    localStorage.setItem(documentModeKey(item), mode);
  } catch {
    // Browsers can disable local storage; the URL still retains the mode.
  }
}

function parseDocumentMode(value: unknown): MaterialMode | undefined {
  return value === 'view' || value === 'edit' ? value : undefined;
}

/** A standalone material's page: full screen only (an old link's `mode` goes). */
export function parseMaterialPageSearch(search: Record<string, unknown>): {
  fullscreen?: true;
  mode?: undefined;
} {
  const { fullscreen } = parseDocumentModeSearch(search);
  return { mode: undefined, ...(fullscreen ? { fullscreen } : {}) };
}

export function parseDocumentModeSearch(search: Record<string, unknown>): {
  mode?: MaterialMode;
  office?: OfficeFormat;
  fullscreen?: true;
} {
  const office = officeHint(search.office);
  const mode = parseDocumentMode(search.mode);
  const fullscreen = search.fullscreen === true || search.fullscreen === 'true';
  return {
    ...(office ? { office } : {}),
    ...(mode ? { mode } : {}),
    ...(fullscreen ? { fullscreen } : {}),
  };
}

export function parseWorkspaceOpenSearch(
  search: Record<string, unknown>
): WorkspaceOpenSearch {
  // Invalid values are cleared explicitly: the router keeps raw keys the
  // parser leaves out.
  // A workspace page's own keys are left to its route.
  return {
    answers: undefined,
    file: undefined,
    make: undefined,
    office: undefined,
    paper: undefined,
    quizFile: undefined,
    run: undefined,
    ...parseOpenPage(search),
    add:
      search.add === 'upload' || search.add === 'create'
        ? search.add
        : undefined,
    c: search.view === 'canvas' ? text(search.c) : undefined,
    chat: search.chat === 'new' ? 'new' : undefined,
    open: search.view === 'canvas' ? text(search.open) : undefined,
    settings: isSettingsView(search.settings) ? search.settings : undefined,
    settingsQuery: isSettingsView(search.settings)
      ? text(search.settingsQuery)
      : undefined,
    view: isWorkspaceView(search.view) ? search.view : undefined,
  };
}

function parseOpenPage(search: Record<string, unknown>): WorkspaceOpenSearch {
  const file = typeof search.file === 'string' ? search.file : undefined;
  const material =
    typeof search.material === 'string' ? search.material : undefined;
  if (file) {
    const raw = Number(search.page);
    const page = Number.isInteger(raw) && raw > 0 ? raw : undefined;
    return {
      file,
      ...(page ? { page } : {}),
      ...parseDocumentModeSearch(search),
    };
  }
  if (material) {
    const item =
      typeof search.item === 'string' && search.item ? search.item : undefined;
    const { fullscreen } = parseDocumentModeSearch(search);
    return {
      material,
      mode: undefined,
      ...(fullscreen ? { fullscreen } : {}),
      ...(item ? { item } : {}),
    };
  }
  return parseMakeQuiz(search);
}

/** Make a quiz's page: pages need their paper, a run its id. */
function parseMakeQuiz(search: Record<string, unknown>): WorkspaceOpenSearch {
  const paper = text(search.paper);
  const answers = text(search.answers);
  const run = text(search.run);
  if (search.make === 'files') return { answers, make: 'files', paper };
  if (search.make === 'pages' && paper)
    return { answers, make: 'pages', paper, quizFile: text(search.quizFile) };
  if (search.make === 'run' && run) return { answers, make: 'run', paper, run };
  return {};
}

const text = (value: unknown) =>
  typeof value === 'string' && value ? value : undefined;
export function openItemFromSearch(
  search: WorkspaceOpenSearch
): OpenItem | null {
  if (search.file) return { id: search.file, kind: 'file', page: search.page };
  if (search.material)
    return search.item
      ? { id: search.material, kind: 'material', target: search.item }
      : { id: search.material, kind: 'material' };
  return null;
}

export function searchFromOpenItem(item: OpenItem | null): WorkspaceOpenSearch {
  if (!item) return {};
  if (item.kind === 'material')
    return item.target
      ? { item: item.target, material: item.id }
      : { material: item.id };
  // Bounding boxes stay in memory. Putting them in search params would create
  // long links and make highlights survive ordinary file navigation.
  return {
    file: item.id,
    ...(item.office ? { office: item.office } : {}),
    ...(item.page ? { page: item.page } : {}),
  };
}
