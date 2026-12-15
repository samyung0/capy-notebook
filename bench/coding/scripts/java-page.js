function worker() {
  return new Worker('./java-worker.js', { type: 'module' });
}
function call(target, data, deadline) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      target.terminate();
      resolve({ timeout: true });
    }, deadline);
    target.onmessage = ({ data }) => {
      clearTimeout(timer);
      resolve(data);
    };
    target.onerror = (event) => {
      clearTimeout(timer);
      reject(new Error(event.message));
    };
    target.postMessage(data);
  });
}

let compiler;
window.testJava = async ({ source, driver, inputs }) => {
  const start = performance.now();
  compiler ??= worker();
  const { bytes, ...status } = await call(compiler, { source, driver }, 60_000);
  const compiled = performance.now();
  if (!bytes) return status;
  const rows = [];
  for (const input of inputs) {
    const instance = worker();
    try {
      rows.push(await call(instance, { bytes, input }, 2000));
    } finally {
      instance.terminate();
    }
  }
  return {
    ...status,
    size: bytes.length,
    compile: compiled - start,
    run: performance.now() - compiled,
    rows,
  };
};
