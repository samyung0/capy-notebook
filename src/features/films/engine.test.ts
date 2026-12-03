// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';

/** engine.ts as a fresh page has it, in a browser whose WebGPU gives
 * `adapter` (no `gpu` at all when undefined, a rejection for an Error). */
async function page(adapter?: object | null) {
  vi.resetModules();
  const requestAdapter = vi.fn(async () => {
    if (adapter instanceof Error) throw adapter;
    return adapter;
  });
  vi.stubGlobal(
    'navigator',
    adapter === undefined ? {} : { gpu: { requestAdapter } }
  );
  return import('./engine');
}

afterEach(() => vi.unstubAllGlobals());

describe('webGpuReady', () => {
  it('is ready when WebGPU gives an adapter', async () => {
    const { webGpuReady } = await page({});
    expect(await webGpuReady()).toBe(true);
  });

  it('is not ready without WebGPU, an adapter, or when asking rejects', async () => {
    expect(await (await page()).webGpuReady()).toBe(false);
    expect(await (await page(null)).webGpuReady()).toBe(false);
    expect(await (await page(new Error('bad options'))).webGpuReady()).toBe(
      false
    );
  });

  it('keeps a yes for the page and asks again after a no', async () => {
    const ready = await page({});
    await Promise.all([ready.webGpuReady(), ready.webGpuReady()]);
    await ready.webGpuReady();
    expect(navigator.gpu.requestAdapter).toHaveBeenCalledTimes(1);
    const none = await page(null);
    await none.webGpuReady();
    await none.webGpuReady();
    expect(navigator.gpu.requestAdapter).toHaveBeenCalledTimes(2);
  });
});
