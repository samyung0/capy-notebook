/**
 * Capy (local change 90): each stroke's `Path2D`, kept until its `commands`
 * change. Upstream parsed the SVG path again at every draw, and a pan, zoom or
 * drag draws every stroke in view each frame: on a 200-stroke board the parse
 * was about half the frame. `commands` is cached on the model and made again
 * when the points, size or width change; the path is parsed again only when
 * the string differs.
 */
const paths = new WeakMap<object, { commands: string; path: Path2D }>();

export function strokePath(model: { readonly commands: string }) {
  const { commands } = model;
  const kept = paths.get(model);
  if (kept?.commands === commands) return kept.path;
  const path = new Path2D(commands);
  paths.set(model, { commands, path });
  return path;
}
