import { useNavigate, useSearch } from '@tanstack/react-router';
import { useMemo, useRef, useState } from 'react';
import {
  useCreateFlashcardSet,
  useCreateQuiz,
  useWorkspaces,
} from '@/api/hooks';
import { PagePanel } from '@/components/app/layout';
import { useStatisticsEditor } from '@/features/blocksuite/useStatisticsEditor';
import { BoardPresenceMarks } from '@/features/canvas/BoardPresenceMarks';
import {
  CanvasBoardPanel,
  CanvasBoardStrip,
  CanvasOpening,
} from '@/features/canvas/CanvasBoardStates';
import { CanvasMaterialCards } from '@/features/canvas/CanvasMaterialCards';
import {
  CanvasMaterialDialog,
  type DialogMaterial,
} from '@/features/canvas/CanvasMaterialDialog';
import { useCanvasBoard } from '@/features/canvas/useCanvasBoard';
import {
  linkFilm,
  linkMaterial,
  useCanvasFilms,
  useCanvasLinks,
  useCanvasMaterials,
} from '@/features/canvas/useCanvasMaterials';
import { useCanvasPicker } from '@/features/canvas/useCanvasPicker';
import { usePlaneEditor } from '@/features/questions/PlaneEditorHost';
import { m } from '@/i18n';
import { useOpenLink } from '@/lib/openLink';

/** One of the person's own canvases as the page's board, in its room as a
 * workspace's is, with no workspace. Its cards are every quiz and set the person
 * can open and every film they can link, each tile in Misc saying its workspace; New makes one in no
 * workspace, and a card opens in a dialog (Epo 2026-11-13, mock
 * DnhMYffHEjdxiUansbBDde A + W1). */
function OwnCanvas({
  checking,
  gone,
  id,
  onRetry,
}: {
  checking: boolean;
  gone: () => boolean;
  id: string;
  onRetry: () => void;
}) {
  const container = useRef<HTMLDivElement>(null);
  const { open } = useSearch({ from: '/auth-shell/canvas' });
  const navigate = useNavigate();
  const link = useOpenLink(
    open,
    (next, replace) =>
      void navigate({
        replace,
        search: (previous) => ({ ...previous, open: next }),
        to: '/canvas',
      })
  );
  const { materials, readAt } = useCanvasMaterials();
  const films = useCanvasFilms();
  const { data: workspaces } = useWorkspaces();
  const linked = useMemo(() => {
    const icons = new Map(
      workspaces?.map(({ id, iconId, iconImageUrl }) => [
        id,
        { iconId, iconImageUrl },
      ])
    );
    const placeOf = (workspaceId: string, name: string) =>
      workspaceId ? { ...icons.get(workspaceId), name } : undefined;
    return {
      films: films?.map((file) =>
        linkFilm(file, placeOf(file.workspaceId, file.workspaceName ?? ''))
      ),
      materials: materials?.flatMap((item) =>
        linkMaterial(item, placeOf(item.workspaceId, item.workspaceName))
      ),
    };
  }, [films, materials, workspaces]);
  const { mutateAsync: createQuiz } = useCreateQuiz();
  const { mutateAsync: createSet } = useCreateFlashcardSet();
  const [editing, setEditing] = useState<DialogMaterial | null>(null);
  const {
    links,
    materials: listed,
    onBoard,
  } = useCanvasLinks({
    account: true,
    canvasId: id,
    // Quiz 1, Quiz 2…: the first number no listed one has, one just made too.
    create: async (kind) => {
      const taken = new Set(links.materials()?.map(({ title }) => title));
      const title = (n: number) =>
        kind === 'quiz'
          ? m.drawing_board_new_quiz_title({ n })
          : m.drawing_board_new_set_title({ n });
      let n = 1;
      while (taken.has(title(n))) n++;
      const { id, name } =
        kind === 'quiz'
          ? await createQuiz({ name: title(n) })
          : await createSet({ name: title(n) });
      return { id, title: name };
    },
    ...linked,
    // A card's header opens a listed one, New the one it made (listed as it
    // lands): the dialog needs no read of its own to know which editor to show.
    open: (materialId, kind) => {
      if (kind === 'film')
        return void navigate({
          params: { fileId: materialId },
          to: '/files/$fileId',
        });
      const known = links.materials()?.find(({ id }) => id === materialId);
      // A card whose quiz or set is not listed (gone, or the list is still
      // loading) says so itself and opens nothing.
      if (!known) return;
      setEditing({ id: known.id, kind, title: known.title });
    },
    readAt,
  });
  const { openPlane, planeEditor } = usePlaneEditor();
  const { openStatistics, statisticsEditor } = useStatisticsEditor();
  const state = useCanvasBoard(container, id, {
    checking,
    gone,
    link,
    onBoard,
    openPlane,
    openStatistics,
    workspace: links,
  });
  return (
    <>
      <div
        className="h-full w-full overflow-hidden [&>div]:h-full"
        ref={container}
      >
        <CanvasBoardPanel onRetry={onRetry} state={state} />
        <CanvasMaterialCards canvasId={id} link={link} materials={listed} />
        <BoardPresenceMarks presence={state.presence} />
        {planeEditor}
        {statisticsEditor}
        <CanvasMaterialDialog
          material={editing}
          onClose={() => setEditing(null)}
        />
      </div>
      <CanvasBoardStrip strip={state.strip} />
    </>
  );
}

/** The account's Canvas page (Epo 2026-11-10, mock KNPB4pYUhSSYUJvuKN1ct7 B):
 * the page is a board, one of the person's own canvases in no workspace, with
 * the canvas picker at the top left (`useCanvasPicker`), which also lists their
 * workspaces' canvases; one of those opens in its workspace. */
export default function CanvasPage() {
  const { c } = useSearch({ from: '/auth-shell/canvas' });
  const navigate = useNavigate();
  const { board, boardKey, checking, dialogs, gone, none, picker, retry } =
    useCanvasPicker({
      c,
      firstTitle: m.canvas_first_title(),
      openOther: (canvas) =>
        void navigate({
          params: { workspaceId: canvas.workspaceId ?? '' },
          search: { c: canvas.id, view: 'canvas' },
          to: '/workspaces/$workspaceId',
        }),
      show: (id, replace = false) =>
        navigate({ replace, search: { c: id }, to: '/canvas' }),
    });

  // In the page panel every account page has, without its phone row: the board
  // fills the panel (Epo 2026-11-12).
  return (
    <PagePanel fill phoneRow={false}>
      {/* The board and the picker over it, level with its ☰ (32px); an open card
          hides the picker, as on a workspace's canvas. */}
      <div
        className="relative min-h-0 flex-1 [--capy-board-menu-size:32px]"
        data-canvas-board
      >
        {board && (
          <OwnCanvas
            checking={checking}
            gone={() => gone(board)}
            id={board}
            key={boardKey}
            onRetry={retry}
          />
        )}
        {none && (
          <p className="t-body m-6 pt-14 text-fg-muted">{m.canvas_none()}</p>
        )}
        {!(board || none) && <CanvasOpening />}
        {picker && (
          // The row stops 8px short of the board's status and ☰ at the top
          // right (--capy-board-chrome, useCanvasBoard): a phone's picker fills
          // it, a wider screen's shrinks into it.
          <div className="absolute top-2 right-[calc(var(--capy-board-chrome,32px)+16px)] left-2 flex sm:right-auto sm:max-w-[calc(100%-var(--capy-board-chrome,32px)-24px)] [&>[data-slot=popover-anchor]]:min-w-0 [&>[data-slot=popover-anchor]]:flex-1 sm:[&>[data-slot=popover-anchor]]:flex-initial [[data-canvas-board]:has(.capy-board[data-editor-open])_&]:hidden">
            {picker}
          </div>
        )}
      </div>
      {dialogs}
    </PagePanel>
  );
}
