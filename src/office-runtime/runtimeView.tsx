import { type ComponentType, lazy } from 'react';

/**
 * A viewer or editor from its chunk. Once the chunk is in (the boot's head
 * start loads it while Capy reads the file) it renders at once: a lazy
 * component suspends even on a loaded chunk, and React then holds the reveal
 * after a Suspense fallback for 300 ms (its fallback throttle).
 */
export function runtimeView<M, P extends object>(
  chunk: (() => Promise<M>) & { loaded: () => M | undefined },
  pick: (module: M) => ComponentType<P>
) {
  const Lazy = lazy(() =>
    chunk().then((module) => ({ default: pick(module) }))
  );
  return function RuntimeView(props: P) {
    const module = chunk.loaded();
    const View = module ? pick(module) : Lazy;
    return <View {...props} />;
  };
}
