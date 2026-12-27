import { useEffect, useState } from 'react';
import { useOwnedFiles, useOwnedMaterials } from '@/api/hooks';
import type { SourceFile } from '@/api/types';
import { ListViewToggle, useListView } from '@/components/app/ListToolbar';
import { Button } from '@/components/ui/Button';
import { SimpleDialog } from '@/components/ui/Dialog';
import { Spinner } from '@/components/ui/feedback';
import { Icon } from '@/components/ui/Icon';
import { SearchInput } from '@/components/ui/SearchInput';
import {
  PickList,
  type PickRow,
  paperFileRows,
} from '@/features/study/assignments/ExistingQuizPicker';
import { sizeLabel } from '@/features/study/practice/practiceText';
import { m } from '@/i18n';
import { materialIconName } from '@/lib/fileIcons';
import { PREF_KEYS } from '@/lib/localPrefs';

/** What a note's pick dialog lists: the quizzes, flashcard sets or films. */
export type EmbedPickKind = 'quiz' | 'flashcards' | 'film';

const TITLE = {
  film: () => m.editor_film(),
  flashcards: () => m.editor_flashcards(),
  quiz: () => m.editor_quiz(),
};
const SEARCH = {
  flashcards: () => m.embed_pick_search_flashcards(),
  quiz: () => m.embed_pick_search_quizzes(),
};

/** Where a note sits: its workspace's items, or the person's own items in no
 * workspace for a note in none (Epo 2026-11-27). */
const scopeOf = (workspaceId: string | undefined) => ({
  scope: 'member' as const,
  ...(workspaceId && { workspaceIds: [workspaceId] }),
  ...(workspaceId === '' && { locations: ['standalone' as const] }),
});

/** Every page of a list, read on until its end: a pick list searches all. */
function useAllPages<T>(query: {
  data?: { pages: { items: T[] }[] };
  error: unknown;
  fetchNextPage: () => unknown;
  hasNextPage: boolean;
  isError: boolean;
  isFetchingNextPage: boolean;
  refetch: () => unknown;
}) {
  const { data, fetchNextPage, hasNextPage, isError, isFetchingNextPage } =
    query;
  useEffect(() => {
    if (hasNextPage && !isFetchingNextPage && !isError) void fetchNextPage();
  }, [fetchNextPage, hasNextPage, isError, isFetchingNextPage]);
  return data && !hasNextPage
    ? data.pages.flatMap((page) => page.items)
    : undefined;
}

function useMaterialRows(
  kind: 'quiz' | 'flashcards',
  workspaceId: string | undefined
) {
  const list = useOwnedMaterials({ kinds: [kind], ...scopeOf(workspaceId) });
  const items = useAllPages(list);
  const rows: PickRow[] | undefined = items
    ?.filter((item) => !item.lostAccess)
    .map((item) => ({
      icon: materialIconName(kind),
      id: item.id,
      meta: item.hidden
        ? m.assignment_paper_hidden()
        : sizeLabel(
            kind,
            (kind === 'quiz' ? item.questionCount : item.cardCount) ?? 0
          ),
      name: item.title,
    }));
  return { list, rows };
}

/** The films a deck in this workspace can place. */
export function useFilmRows(workspaceId: string | undefined) {
  const list = useOwnedFiles({ kinds: ['film'], ...scopeOf(workspaceId) });
  const items = useAllPages(list);
  return { list, rows: items && paperFileRows(items) };
}

/** The films an item in this workspace ('' for none) can link: every one the
 * person manages, wherever it is (Epo 2026-12-24), the item's own place first
 * and each other's workspace named. With `workspaceId` undefined, a bank's
 * question, every film they can open: saving copies it (Epo 2026-12-22). */
function useLinkableFilmRows(workspaceId: string | undefined) {
  const list = useOwnedFiles({ kinds: ['film'], scope: 'member' });
  const items = useAllPages(list);
  if (!items || workspaceId === undefined)
    return { list, rows: items && paperFileRows(items) };
  const here = (file: SourceFile) => file.workspaceId === workspaceId;
  const managed = items.filter((file) => file.rights?.trash);
  return {
    list,
    rows: paperFileRows(
      [...managed.filter(here), ...managed.filter((file) => !here(file))],
      (file) => (here(file) ? undefined : file.workspaceName || undefined)
    ),
  };
}

type Choices = {
  list: { error: unknown; isError: boolean; refetch: () => unknown };
  rows: PickRow[] | undefined;
};

/** Shared by notes and slides. The list response includes signed thumbnails,
 * so browsing choices never downloads a film. */
export function FilmChoices({
  list,
  rows,
  query,
  onQuery,
  picked,
  onPick,
}: Choices & {
  query: string;
  onQuery: (query: string) => void;
  picked?: string;
  onPick: (id: string) => void;
}) {
  const [view, setView] = useListView(PREF_KEYS.filmPickerView);
  const { error, isError, refetch } = list;
  return (
    <div className="flex min-h-0 flex-1 flex-col sm:h-[min(56dvh,480px)] sm:flex-auto">
      <div className="flex shrink-0 items-center gap-3">
        <SearchInput
          aria-label={m.embed_pick_search_films()}
          onChange={(event) => onQuery(event.target.value)}
          placeholder={m.embed_pick_search_films()}
          value={query}
          wrapperClassName="h-8 min-w-0 flex-1"
        />
        <ListViewToggle onViewChange={setView} view={view} />
      </div>
      <div className="mt-3 min-h-0 flex-1 overflow-y-auto">
        <PickList
          empty={m.film_none()}
          failed={isError ? { error, retry: () => void refetch() } : undefined}
          label={m.editor_film()}
          onPick={onPick}
          picked={picked}
          query={query}
          rows={rows}
          view={view}
        />
      </div>
    </div>
  );
}

type PickProps = {
  onClose: () => void;
  /** Once it has gone: focus goes back to the note, not where the dialog
   * last had it. */
  onClosed: () => void;
  onCreate?: () => void;
  onInsert: (id: string) => Promise<void> | void;
  /** The note's workspace, '' for a note in none, undefined for a bank's
   * question. */
  workspaceId: string | undefined;
};

/** A note's Quiz, Flashcards or Film (Epo 2026-11-27, mock A): the Existing
 * file dialog's search and pick list over what the note's workspace holds, or
 * the films the person can link.
 * Insert hands on the one picked; a quiz or set may instead be made new
 * (`onCreate`), as the one-click insert does when the workspace holds none. */
export function EmbedPickDialog({
  kind,
  ...props
}: PickProps & { kind: EmbedPickKind }) {
  return kind === 'film' ? (
    <FilmPick {...props} />
  ) : (
    <MaterialPick kind={kind} {...props} />
  );
}

function FilmPick(props: PickProps) {
  const { list, rows } = useLinkableFilmRows(props.workspaceId);
  return <PickDialog kind="film" list={list} rows={rows} {...props} />;
}

function MaterialPick({
  kind,
  ...props
}: PickProps & { kind: 'quiz' | 'flashcards' }) {
  const { list, rows } = useMaterialRows(kind, props.workspaceId);
  return <PickDialog kind={kind} list={list} rows={rows} {...props} />;
}

function PickDialog({
  kind,
  list,
  onClose,
  onClosed,
  onCreate,
  onInsert,
  rows,
}: PickProps & {
  kind: EmbedPickKind;
} & Choices) {
  const [query, setQuery] = useState('');
  const [picked, setPicked] = useState<string>();
  const [inserting, setInserting] = useState(false);
  const insert = () => {
    if (!picked) return;
    setInserting(true);
    // A refusal is said by the mutation's own toast; the dialog stays.
    Promise.resolve(onInsert(picked))
      .then(onClose, () => undefined)
      .finally(() => setInserting(false));
  };
  return (
    <SimpleDialog
      action={
        <Button
          disabled={!picked || inserting}
          onClick={insert}
          size="md"
          type="button"
        >
          {inserting ? <Spinner /> : m.action_insert()}
        </Button>
      }
      compactFooter
      onClose={onClose}
      onCloseAutoFocus={(event) => {
        event.preventDefault();
        onClosed();
      }}
      open
      pending={inserting}
      title={TITLE[kind]()}
      width={kind === 'film' ? 720 : 600}
    >
      {kind === 'film' ? (
        <FilmChoices
          list={list}
          onPick={setPicked}
          onQuery={setQuery}
          picked={picked}
          query={query}
          rows={rows}
        />
      ) : (
        <div className="flex min-h-0 flex-1 flex-col">
          <SearchInput
            aria-label={SEARCH[kind]()}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={SEARCH[kind]()}
            value={query}
            wrapperClassName="h-8 min-w-0"
          />
          <div className="mt-2 min-h-60 flex-1 overflow-y-auto">
            <PickList
              failed={
                list.isError
                  ? { error: list.error, retry: () => void list.refetch() }
                  : undefined
              }
              label={TITLE[kind]()}
              onPick={setPicked}
              picked={picked}
              query={query}
              rows={rows}
            />
            {/* Right under the last row (Epo 2026-11-27). */}
            {onCreate && (
              <Button
                className="mt-2"
                disabled={inserting}
                onClick={() => {
                  onCreate();
                  onClose();
                }}
                size="md"
                type="button"
                variant="outline"
              >
                <Icon name="plus" />
                {m.embed_pick_create_new()}
              </Button>
            )}
          </div>
        </div>
      )}
    </SimpleDialog>
  );
}
