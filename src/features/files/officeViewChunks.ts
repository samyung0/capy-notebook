import type { OfficeFormat } from './officeProtocol';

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

/** Each Office format's view: the route starts its import once the file's
 * row names the format (`prefetchOfficeFile`), and `FileViewer` renders it
 * without suspending once it is in. */
export const officeViewChunks = {
  docx: chunk(() => import('./DocxView')),
  pptx: chunk(() => import('./PptxView')),
  xlsx: chunk(() => import('./SheetView')),
} satisfies Record<OfficeFormat, unknown>;
