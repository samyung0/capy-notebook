// Injected before any page script (Playwright addInitScript): records the page's WebGPU work
// without touching Capy's code, so the single-pass draw (origin/main) and the batched one are
// measured alike. Each submit: when it was made and when its work was done (its own
// onSubmittedWorkDone), and the fractal's last uniform write before it (size: width, height,
// then the old draw's iteration count or the batch's from and to). Storage buffers: live and
// peak bytes. Animation frames: every frame's time, for gaps.
(() => {
  if (!('GPUQueue' in window)) return;
  const UNIFORM_BYTES = 112; // fractal.ts: 32 + 4 × 20
  const STORAGE = 0x80;
  const g = { submits: [], storage: 0, peak: 0, frames: [], uniform: null, input: 0 };
  window.__gpu = g;
  const Q = GPUQueue.prototype;
  const submit = Q.submit;
  const done = Q.onSubmittedWorkDone;
  Q.submit = function (buffers) {
    const record = { t: performance.now(), done: 0, uniform: g.uniform };
    g.uniform = null;
    g.submits.push(record);
    const out = submit.call(this, buffers);
    done.call(this).then(() => {
      record.done = performance.now();
    });
    // a WebGPU canvas reads back only in its submit's task: `grab` (a canvas) is copied after
    // each submit, its last copy the picture shown (slow: a separate run from the timed ones)
    if (g.grab) {
      g.copy ??= document.createElement('canvas');
      g.copy.width = g.grab.width;
      g.copy.height = g.grab.height;
      g.copy.getContext('2d').drawImage(g.grab, 0, 0);
    }
    return out;
  };
  const writeBuffer = Q.writeBuffer;
  Q.writeBuffer = function (buffer, offset, data, ...rest) {
    if (buffer.size === UNIFORM_BYTES && data instanceof Float32Array)
      g.uniform = Array.from(data.subarray(0, 4));
    return writeBuffer.call(this, buffer, offset, data, ...rest);
  };
  const createBuffer = GPUDevice.prototype.createBuffer;
  GPUDevice.prototype.createBuffer = function (descriptor) {
    const buffer = createBuffer.call(this, descriptor);
    if (descriptor.usage & STORAGE) {
      g.storage += descriptor.size;
      g.peak = Math.max(g.peak, g.storage);
      const destroy = buffer.destroy;
      let gone = false;
      buffer.destroy = function () {
        if (!gone) g.storage -= descriptor.size;
        gone = true;
        return destroy.call(this);
      };
    }
    return buffer;
  };
  const frame = (t) => {
    g.frames.push(t);
    if (g.frames.length > 20_000) g.frames.splice(0, 10_000);
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
  // a slider's last move (the app's sliders are range inputs)
  addEventListener('input', () => {
    g.input = performance.now();
  }, true);
})();
