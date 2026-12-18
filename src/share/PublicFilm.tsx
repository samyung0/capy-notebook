import {
  lazy,
  Suspense,
  useContext,
  useEffect,
  useState,
  useSyncExternalStore,
} from 'react';
import { anonymousNoteFilm } from '@/api/anonymous';
import type { AnonymousFilm, FilmDisplay } from '@/api/types';
import { FilmPlaceholder } from '@/features/films/FilmPlaceholder';
import { CannotShow } from '@/features/materials/CannotShow';
import { StaticFilm } from '@/features/materials/staticViews';
import { m } from '@/i18n';
import { PublicEmbedsContext } from './publicEmbeds';

const FilmView = lazy(() => import('@/features/films/FilmView'));

function watchTheme(update: () => void) {
  const observer = new MutationObserver(update);
  observer.observe(document.documentElement, { attributeFilter: ['class'] });
  return () => observer.disconnect();
}

type Props = Partial<FilmDisplay> & { fileId: string; width?: string };

function Player({ fileId, hideControls, transparent }: Props) {
  const token = useContext(PublicEmbedsContext)?.token;
  const [link, setLink] = useState<AnonymousFilm | null>();
  const dark = useSyncExternalStore(watchTheme, () =>
    document.documentElement.classList.contains('dark')
  );
  useEffect(() => {
    if (!token) return;
    const controller = new AbortController();
    anonymousNoteFilm(token, fileId, controller.signal).then(setLink, () => {
      if (!controller.signal.aborted) setLink(null);
    });
    return () => controller.abort();
  }, [token, fileId]);
  if (!token || link === null)
    return <CannotShow label={m.film_cannot_show()} />;
  if (!link) return <FilmPlaceholder hideControls={hideControls} />;
  const hidden = hideControls ?? link.filmDisplay?.hideControls ?? false;
  return (
    <Suspense fallback={<FilmPlaceholder hideControls={hidden} />}>
      <FilmView
        dark={dark}
        display={{
          hideControls: hidden,
          transparent: transparent ?? link.filmDisplay?.transparent ?? false,
        }}
        embedded
        id={fileId}
        name={m.file_kind_film()}
        url={link.url}
      />
    </Suspense>
  );
}

export function PublicFilm(props: Props) {
  return (
    <StaticFilm
      fileId={props.fileId}
      hideControls={props.hideControls}
      width={props.width}
    >
      <Player {...props} />
    </StaticFilm>
  );
}
