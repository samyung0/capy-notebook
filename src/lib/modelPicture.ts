// One bounded upload through the usual image reservation. Only the still
// goes to the image key. See imagecheck.SplitPicture for the wire format.
const footer = new TextEncoder().encode('CAPY3D01');
const modelName = /\.model\.(webp|png|jpe?g)$/i;
export const modelAsset = (id?: string) => !!id?.startsWith('asset_model_');
/** By name, for a board's synchronous Open 3D label only: anything that keeps
 * or uploads the picture asks hasModel. */
export const modelFile = (file?: Blob | null): boolean =>
  file instanceof File && file.lastModified === 0 && modelName.test(file.name);
/** A picture carrying a model, by its footer: a rewrap (a paste, a new Blob)
 * keeps the bytes where it drops the name (Epo 2026-12-17). */
export async function hasModel(file?: Blob | null) {
  if (!file || file.size <= 12) return false;
  const tail = new Uint8Array(await file.slice(-footer.length).arrayBuffer());
  return footer.every((b, i) => tail[i] === b);
}
export type ModelLoader = (signal: AbortSignal) => Promise<string>;
type Reference = { assetId: string } | { drawingId: string; sourceId: string };

// A Blob slice shares its backing store. Reopening a board should never
// allocate one model-sized buffer per reference.
let spaces: Blob | undefined;
function padding(length: number) {
  if (!length) return '';
  spaces ??= new Blob([' '.repeat(256 * 1024)]);
  return spaces.slice(0, length);
}
export function modelPicture(still: Blob, model: string, size?: number) {
  const bytes = new TextEncoder().encode(model);
  // A stored picture carries only a short reference on subsequent saves.
  // Pad to its actual charge so even offline boards count the full size.
  const length =
    size === undefined ? Math.max(256, bytes.length) : size - still.size - 12;
  if (length < bytes.length || length > 256 * 1024)
    throw new Error('Invalid picture size');
  const count = new DataView(new ArrayBuffer(4));
  count.setUint32(0, length);
  return new File(
    [still, bytes, padding(length - bytes.length), count, footer],
    `structure.model.${still.type.split('/')[1]}`,
    // File metadata survives a local drawing's IndexedDB round trip.
    // A user-picked raster with the same name remains an ordinary image.
    { lastModified: 0, type: still.type }
  );
}
export async function linkedPicture(
  still: Blob,
  assetId: string,
  size: number
) {
  return modelAsset(assetId) && !(await hasModel(still))
    ? modelPicture(still, JSON.stringify({ assetId }), size)
    : still;
}
export async function splitPicture(file: Blob) {
  const tail = new DataView(await file.slice(-12).arrayBuffer());
  if (
    tail.byteLength !== 12 ||
    !footer.every((b, i) => tail.getUint8(4 + i) === b)
  )
    throw new Error('Missing model');
  const n = tail.getUint32(0);
  if (n > 256 * 1024 || n + 12 >= file.size) throw new Error('Invalid model');
  const end = file.size - 12 - n;
  return {
    model: await file.slice(end, end + n).text(),
    still: file.slice(0, end, file.type),
  };
}

async function readModel(url: string | undefined, signal: AbortSignal) {
  if (!url) throw new Error('Missing model');
  const response = await fetch(url, { credentials: 'omit', signal });
  if (!response.ok) throw new Error('Model unavailable');
  const blob = await response.blob();
  if (blob.size > 256 * 1024) throw new Error('Model too large');
  return blob.text();
}
export function assetModel(id: string, shared?: string): ModelLoader {
  return async (signal) => {
    if (shared)
      return readModel(shared.replace('/assets/', '/models/'), signal);
    const { resolveEditorAsset } = await import('@/api/editorAssets');
    return readModel(
      (await resolveEditorAsset(id, signal, true)).modelUrl,
      signal
    );
  };
}
export function bankModel(url: string): ModelLoader | undefined {
  if (modelName.test(url)) return (signal) => readModel(url + '.json', signal);
}
const sharedUrls = new WeakMap<Blob, string>();
export function sharedPicture(still: Blob, assetId: string, url: string) {
  const file = modelPicture(still, JSON.stringify({ assetId }));
  sharedUrls.set(file, url);
  return file;
}
export function pictureModel(file: Blob): ModelLoader {
  return async (signal) => {
    const { model } = await splitPicture(file);
    const payload = JSON.parse(model) as Reference | { data: string };
    if ('assetId' in payload)
      return assetModel(payload.assetId, sharedUrls.get(file))(signal);
    if ('drawingId' in payload) {
      const { fetchDrawingModel } = await import(
        '@/features/quizzes/drawing/drawingBoards'
      );
      return fetchDrawingModel(payload.drawingId, payload.sourceId, signal);
    }
    return model;
  };
}
