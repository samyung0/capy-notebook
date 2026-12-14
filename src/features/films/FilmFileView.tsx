import { useState } from 'react';
import { useUpdateFile } from '@/api/hooks';
import type { FilmDisplay, ViewableFile } from '@/api/types';
import { Button } from '@/components/ui/Button';
import { m } from '@/i18n';
import { FilmSettings, originalDisplay } from './FilmSettings';
import FilmView from './FilmView';

/** Preview changes on the running player without opening another GPU device. */
export default function FilmFileView({
  file,
  canEdit,
  onRetry,
}: {
  file: ViewableFile;
  canEdit: boolean;
  onRetry: () => void;
}) {
  const [preview, setPreview] = useState<{
    display: FilmDisplay;
    drawn: boolean;
  }>();
  const { mutate, isPending } = useUpdateFile(file.workspaceId);
  const close = () => setPreview(undefined);
  return (
    <div className="flex h-full min-h-0 flex-col">
      {preview && canEdit && (
        <div className="flex max-h-[50%] shrink-0 flex-wrap items-center justify-between gap-3 overflow-y-auto border-divider border-b px-4 py-3 sm:px-6">
          <fieldset className="min-w-0" disabled={isPending}>
            <legend className="font-semibold">{m.film_embed_settings()}</legend>
            <FilmSettings
              drawn={preview.drawn}
              onChange={(display) => setPreview({ ...preview, display })}
              value={preview.display}
            />
          </fieldset>
          <div className="ml-auto flex gap-2">
            <Button
              disabled={isPending}
              onClick={close}
              size="sm"
              variant="outline"
            >
              {m.action_cancel()}
            </Button>
            <Button
              disabled={isPending}
              onClick={() =>
                mutate(
                  { filmDisplay: preview.display, id: file.id },
                  { onSuccess: close }
                )
              }
              size="sm"
            >
              {m.action_save()}
            </Button>
          </div>
        </div>
      )}
      <div className="min-h-0 flex-1">
        <FilmView
          display={canEdit ? preview?.display : undefined}
          id={file.id}
          name={file.name}
          onRetry={onRetry}
          onSettings={
            canEdit && !preview
              ? (drawn) =>
                  setPreview({
                    display: file.filmDisplay ?? originalDisplay,
                    drawn,
                  })
              : undefined
          }
          sha={file.sha}
          url={file.url}
        />
      </div>
    </div>
  );
}
