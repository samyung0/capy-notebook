import { useInfiniteQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import {
  type CanvasListItem,
  canvasSnapshot,
  copyCanvasesQuery,
} from '@/api/canvas';
import { Button } from '@/components/ui/Button';
import { SimpleDialog } from '@/components/ui/Dialog';
import { Spinner } from '@/components/ui/feedback';
import type {
  CanvasCopy,
  mountDrawingBoard,
} from '@/features/blocksuite/drawingBoard';
import {
  PICTURE_BYTES_MAX,
  pictureBytesRefusal,
} from '@/features/blocksuite/serverDrawn';
import { loadAsset } from '@/features/materials/assetLoader';
import { m } from '@/i18n';
import { CopyError, errorCopy } from '@/lib/errors';
import { fitImageOffThread } from '@/lib/fitImageOffThread';
import { linkedPicture } from '@/lib/modelPicture';

/** All picture ids are source-owned. Only read their files after confirmation,
 * once per file, under the same cap as a paste. Done uploads the new ids. */
async function picturesOf(
  source: string,
  copy: CanvasCopy,
  signal: AbortSignal
) {
  const files = new Map<string, Blob>();
  let total = 0;
  for (const [asset, id] of copy.images) {
    signal.throwIfAborted();
    const image = await loadAsset(asset, { signal });
    signal.throwIfAborted();
    if (image.materialId !== source || image.purpose !== 'image' || !image.blob)
      throw new CopyError(m.canvas_copy_missing_image());
    const picture = await linkedPicture(image.blob, asset, image.sizeBytes);
    const file =
      picture instanceof File
        ? picture
        : new File([picture], 'picture', { type: picture.type });
    const compressed = await fitImageOffThread(file, PICTURE_BYTES_MAX, {
      signal,
    });
    total += compressed.size;
    const over = pictureBytesRefusal([], total);
    if (over) throw new CopyError(over);
    files.set(id, compressed);
  }
  return files;
}

export default function CopyCanvasDialog({
  sample,
  prepare,
  onClose,
  onAdd,
}: {
  sample: boolean;
  prepare: ReturnType<typeof mountDrawingBoard>['prepareCopy'];
  onClose: () => void;
  onAdd: (copy: CanvasCopy, files: Map<string, Blob>) => void;
}) {
  const {
    data,
    hasNextPage,
    isFetchingNextPage,
    isFetchNextPageError,
    fetchNextPage,
    isError,
    refetch,
  } = useInfiniteQuery(copyCanvasesQuery());
  const [source, setSource] = useState<CanvasListItem>();
  const [copy, setCopy] = useState<CanvasCopy>();
  const [error, setError] = useState<string>();
  const [adding, setAdding] = useState(false);
  const pending = useRef<AbortController | null>(null);
  useEffect(() => {
    if (!source) return;
    const controller = new AbortController();
    pending.current = controller;
    const { signal } = controller;
    void canvasSnapshot(source.id, signal)
      .then(async (snapshot) => {
        if (signal.aborted) return;
        if (!snapshot.state) throw new CopyError(m.canvas_copy_empty());
        const result = await prepare(snapshot, sample);
        if (!signal.aborted) setCopy(result);
      })
      .catch((reason: unknown) => {
        if (!signal.aborted)
          setError(errorCopy(reason, m.canvas_copy_failed()));
      });
    return () => controller.abort();
  }, [source, sample, prepare]);
  const reset = () => {
    pending.current?.abort();
    setCopy(undefined);
    setSource(undefined);
    setError(undefined);
  };
  const add = async () => {
    const signal = pending.current?.signal;
    if (!(source && copy && signal) || signal.aborted || adding) return;
    setAdding(true);
    try {
      const files = await picturesOf(source.id, copy, signal);
      if (!signal.aborted) onAdd(copy, files);
    } catch (reason) {
      if (signal.aborted) return;
      setError(errorCopy(reason, m.canvas_copy_failed()));
      setAdding(false);
    }
  };
  const options = data?.pages.flatMap((page) => page.items);
  return (
    <SimpleDialog
      action={
        copy?.count ? (
          <Button disabled={adding} onClick={() => void add()} type="button">
            {adding && <Spinner className="size-4" />}
            {m.canvas_copy_action()}
          </Button>
        ) : undefined
      }
      onBack={source && !adding ? reset : undefined}
      onClose={() => {
        pending.current?.abort();
        onClose();
      }}
      open
      pending={adding}
      title={m.canvas_copy_open()}
    >
      <div className="flex flex-col gap-3">
        {source ? (
          <div className="flex flex-col gap-2">
            <strong className="break-words">{source.title}</strong>
            {!(copy || error) && <Spinner />}
            {copy && copy.omitted.size > 0 && (
              <div
                className="rounded-input border border-line p-3"
                role="status"
              >
                <p className="font-medium">{m.canvas_copy_warning()}</p>
                <ul className="list-disc ps-5">
                  {[...copy.omitted].map(([reason, count]) => (
                    <li className="break-words" key={reason}>
                      {reason} × {count}
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {copy?.count === 0 && <p>{m.canvas_copy_empty()}</p>}
            {error && <p role="alert">{error}</p>}
          </div>
        ) : (
          <>
            {options?.length === 0 && <p>{m.canvas_copy_none()}</p>}
            {options?.map((canvas) => (
              <button
                className="flex min-w-0 cursor-pointer items-center gap-3 rounded-input border border-line p-2 text-left hover:bg-surface-hover-bg"
                key={canvas.id}
                onClick={() => setSource(canvas)}
                type="button"
              >
                {canvas.thumbnailUrl && (
                  <img
                    alt=""
                    className="h-10 w-16 shrink-0 rounded-input bg-white object-contain"
                    loading="lazy"
                    src={canvas.thumbnailUrl}
                  />
                )}
                <span className="flex min-w-0 flex-col">
                  <span className="truncate font-medium">{canvas.title}</span>
                  {canvas.workspaceName && (
                    <span className="t-meta truncate text-fg-muted">
                      {[canvas.workspaceName, canvas.creatorName]
                        .filter(Boolean)
                        .join(' · ')}
                    </span>
                  )}
                </span>
              </button>
            ))}
            {isError && <p role="alert">{m.files_canvases_load_failed()}</p>}
            {!options && !isError && <Spinner />}
            {(hasNextPage || isError) && (
              <Button
                disabled={isFetchingNextPage}
                onClick={() =>
                  void (isError && !isFetchNextPageError
                    ? refetch()
                    : fetchNextPage())
                }
                type="button"
                variant="outline"
              >
                {isError ? m.error_action_retry() : m.list_load_more()}
              </Button>
            )}
          </>
        )}
      </div>
    </SimpleDialog>
  );
}
