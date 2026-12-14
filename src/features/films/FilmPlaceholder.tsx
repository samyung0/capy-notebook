import { Skeleton } from '@/components/ui/feedback';

/** The note's MediaFrame supplies the saved width. Before the CMV header
 * arrives, reserve the usual 16:9 picture and FilmPlayer's one or two rows. */
export function FilmPlaceholder({ hideControls }: { hideControls?: boolean }) {
  return (
    <Skeleton className="@container/film w-full rounded-none">
      <div className="aspect-video" />
      {!hideControls && <div className="@max-[230px]/film:h-22 h-13.5" />}
    </Skeleton>
  );
}
