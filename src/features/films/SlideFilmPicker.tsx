import { lazy, Suspense, useRef, useState } from 'react';
import { useFileLinks } from '@/api/hooks';
import { Button } from '@/components/ui/Button';
import { SimpleDialog } from '@/components/ui/Dialog';
import { Skeleton, Spinner } from '@/components/ui/feedback';
import { SearchInput } from '@/components/ui/SearchInput';
import { userToast } from '@/components/ui/userToast';
import { useFilmRows } from '@/features/notes/blocks/EmbedPickDialog';
import { PickList } from '@/features/study/assignments/ExistingQuizPicker';
import { m } from '@/i18n';
import { filmLink } from './filmLink';
import { captureStill } from './filmStill';

const FilmView = lazy(() => import('./FilmView'));

const CMV = /\.cmv$/i;

/**
 * Insert › Manim film (mock section 4): the workspace's films, then the one
 * picked in its own player, opened on its first frame; Insert takes the
 * frame shown as the slide's picture, linked to the film.
 */
export function SlideFilmPicker({
  onClose,
  onInsert,
  workspaceId,
}: {
  onClose: () => void;
  onInsert: (still: ArrayBuffer, name: string, link: string) => void;
  /** The deck's workspace, '' for a deck in none. */
  workspaceId: string;
}) {
  const { list, rows } = useFilmRows(workspaceId);
  const [query, setQuery] = useState('');
  const [picked, setPicked] = useState<string>();
  const [framing, setFraming] = useState(false);
  const [capturing, setCapturing] = useState(false);
  const film = useRef<HTMLDivElement>(null);
  const name = rows?.find((row) => row.id === picked)?.name ?? '';
  const {
    data: links,
    isError: linkFailed,
    refetch,
  } = useFileLinks(framing && picked ? picked : '', { errorBoundary: false });

  const insert = () => {
    const box = film.current;
    if (!(box && picked)) return;
    setCapturing(true);
    captureStill(box)
      .then(async (still) => {
        onInsert(
          await still.arrayBuffer(),
          `${name.replace(CMV, '') || 'film'}.jpg`,
          filmLink(picked, window.location.origin)
        );
        onClose();
      })
      .catch(() =>
        userToast({ title: m.film_still_failed(), variant: 'error' })
      )
      .finally(() => setCapturing(false));
  };

  if (framing && picked)
    return (
      <SimpleDialog
        action={
          <Button
            disabled={!links || capturing}
            onClick={insert}
            size="md"
            type="button"
          >
            {capturing ? <Spinner /> : m.action_insert()}
          </Button>
        }
        compactFooter
        footer={
          <Button
            onClick={() => setFraming(false)}
            size="md"
            type="button"
            variant="outline"
          >
            {m.action_back()}
          </Button>
        }
        onBack={() => setFraming(false)}
        onClose={onClose}
        open
        pending={capturing}
        title={name}
        width={640}
      >
        <p className="pb-3 text-fg-muted">{m.film_insert_frame_hint()}</p>
        <div ref={film}>
          {linkFailed ? (
            <Button onClick={() => void refetch()} variant="outline">
              {m.error_action_retry()}
            </Button>
          ) : links ? (
            <Suspense
              fallback={
                <Skeleton className="aspect-video w-full rounded-none" />
              }
            >
              <FilmView
                embedded
                fresh
                id={picked ?? ''}
                key={links.url}
                name={name}
                onRetry={() => void refetch()}
                sha={links.sourceSHA256}
                url={links.url}
              />
            </Suspense>
          ) : (
            <Skeleton className="aspect-video w-full rounded-none" />
          )}
        </div>
      </SimpleDialog>
    );

  return (
    <SimpleDialog
      action={
        <Button
          disabled={!picked}
          onClick={() => setFraming(true)}
          size="md"
          type="button"
        >
          {m.action_next()}
        </Button>
      }
      compactFooter
      onClose={onClose}
      open
      title={m.files_office_pptx_film()}
      width={600}
    >
      <div className="flex min-h-0 flex-1 flex-col">
        <SearchInput
          aria-label={m.embed_pick_search_films()}
          onChange={(event) => setQuery(event.target.value)}
          placeholder={m.embed_pick_search_films()}
          value={query}
          wrapperClassName="h-8 min-w-0"
        />
        <div className="mt-2 min-h-60 flex-1 overflow-y-auto">
          <PickList
            empty={m.film_none()}
            failed={
              list.isError
                ? { error: list.error, retry: () => void list.refetch() }
                : undefined
            }
            label={m.files_office_pptx_film()}
            onPick={setPicked}
            picked={picked}
            query={query}
            rows={rows}
          />
        </div>
      </div>
    </SimpleDialog>
  );
}
