import { useState } from 'react';
import { CannotShow } from '@/features/materials/CannotShow';
import { m } from '@/i18n';
import { cn } from '@/lib/cn';

export function FilmStillFallback({
  contain,
  name,
  noGPU,
  still,
}: {
  contain?: boolean;
  name: string;
  noGPU?: boolean;
  still?: string;
}) {
  const [failedStill, setFailedStill] = useState<string>();
  if (!still || failedStill === still)
    return (
      <CannotShow
        label={noGPU ? m.files_film_webgpu_title() : m.film_cannot_show()}
      />
    );
  return (
    <figure
      className={cn(
        'flex flex-col items-center justify-center',
        contain && 'size-full'
      )}
    >
      <img
        alt={name}
        className="min-h-0 w-full object-contain"
        draggable={false}
        onError={() => setFailedStill(still)}
        src={still}
      />
      <figcaption className="max-w-full text-center font-sans text-fg-muted text-xs">
        {noGPU ? m.files_film_webgpu_still() : m.film_playback_still()}
      </figcaption>
    </figure>
  );
}
