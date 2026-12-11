import type { ComponentType } from 'react';
import { PaneLoading } from '@/components/ui/feedback';
import { m } from '@/i18n';
import { type Chunk, useLoadedChunk } from '@/lib/useLoadedChunk';

/**
 * A viewer or editor from its chunk, drawn without React Suspense (Q875 A,
 * Q883 A): the runtime's loading screen until the chunk is in (the boot's
 * head start loads it while Capy reads the file), then the view at once. A
 * failed load throws to the error boundary above, as React.lazy's did.
 */
export function runtimeView<M, P extends object>(
  chunk: Chunk<M>,
  pick: (module: M) => ComponentType<P>
) {
  return function RuntimeView(props: P) {
    const module = useLoadedChunk(chunk);
    if (!module)
      return <PaneLoading message={m.files_office_runtime_loading()} />;
    const View = pick(module);
    return <View {...props} />;
  };
}
