// Init script for film_bench.mjs: records, in the app's own page, when a film's first picture
// shows (a drawn film's first draw once its first second has reached the player) and what each
// of its frames costs. A drawn film's draws are the calls to its canvas's
// getCurrentTexture (the engine asks once a draw); their cost is the animation-frame callback
// they ran in. Times are epoch ms (marks) or performance.now() ms (draws, frames).
(() => {
  if (window.top !== window) return;
  const epoch = () => performance.timeOrigin + performance.now();
  const probe = { draws: [], frames: [], marks: {}, on: false };
  window.__film = probe;

  let drew = false;
  const proto = window.GPUCanvasContext?.prototype;
  if (proto) {
    const current = proto.getCurrentTexture;
    proto.getCurrentTexture = function () {
      drew = true;
      // the player draws an empty frame before any of the film has reached it
      if (probe.marks.firstTake) probe.marks.firstDraw ??= epoch();
      return current.call(this);
    };
  }
  // the film worker's first second of a drawn film (film.worker.ts posts `take`s)
  const Native = window.Worker;
  window.Worker = class extends Native {
    constructor(...args) {
      super(...args);
      this.addEventListener("message", (event) => {
        if (event.data?.type === "take") probe.marks.firstTake ??= epoch();
      });
    }
  };
  const raf = window.requestAnimationFrame.bind(window);
  window.requestAnimationFrame = (callback) =>
    raf((time) => {
      const start = performance.now();
      drew = false;
      try {
        callback(time);
      } finally {
        if (drew && probe.on) probe.draws.push([start, performance.now() - start]);
      }
    });
  // every frame the page is given, drawn film or not
  const tick = (time) => {
    if (probe.on) probe.frames.push(time);
    raf(tick);
  };
  raf(tick);

  for (const [event, mark] of [
    ["loadeddata", "videoReady"],
    ["playing", "videoPlaying"],
  ])
    document.addEventListener(event, () => (probe.marks[mark] ??= epoch()), true);
})();
