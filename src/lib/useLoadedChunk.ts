import { useEffect, useState } from 'react';

/** A code chunk loaded once; `loaded` is its module once it is in. */
export type Chunk<M> = (() => Promise<M>) & { loaded: () => M | undefined };

/** `load` once; `loaded` is the module once it is in. A failed load is
 * forgotten, so the next caller loads again. */
export function chunk<M>(load: () => Promise<M>) {
  let loading: Promise<M> | undefined;
  let module: M | undefined;
  const start = () => {
    loading ??= load().then(
      (value) => {
        module = value;
        return value;
      },
      (error: unknown) => {
        loading = undefined;
        throw error;
      }
    );
    return loading;
  };
  return Object.assign(start, { loaded: () => module });
}

/**
 * The chunk's module, read without React Suspense: a lazy component suspends
 * on its first render even when its chunk is in, and React then holds the
 * reveal 300 ms after its fallback showed (Q875 A, Q883 A). Undefined while
 * the chunk loads; a failed load throws here, for the error boundary, and a
 * remount (the boundary's reset) loads it again.
 */
export function useLoadedChunk<M>(chunk: Chunk<M>) {
  const [module, setModule] = useState(chunk.loaded);
  const [failure, setFailure] = useState<{ error: unknown } | null>(null);
  useEffect(() => {
    if (module) return;
    let live = true;
    chunk().then(
      (value) => {
        if (live) setModule(() => value);
      },
      (error: unknown) => {
        if (live) setFailure({ error });
      }
    );
    return () => {
      live = false;
    };
  }, [chunk, module]);
  if (failure) throw failure.error;
  return module;
}
