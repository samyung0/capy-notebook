// Loads ManimGX's vendored engine (?v= its version) in this frame and sets window.engine to the
// promise of it, ready to draw: its WebAssembly up and its GPU up (src/features/films/engine.ts).
// It takes no fonts: they only set the words of the engine's own face, which Capy hides, and
// the film's own text comes as paths.
const query = new URLSearchParams(location.search);
const base = `/vendor/manimgx/${query.get('v')}/`;

window.engine = (async () => {
  const engine = await import(`${base}engine.js`);
  await engine.default({ module_or_path: `${base}engine.wasm` });
  await engine.init([]);
  return engine;
})();
