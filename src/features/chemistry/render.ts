import type { GLViewer } from '3dmol';
import { m } from '@/i18n';
import { modelSource } from './source';
import 'katex/dist/katex.min.css';

const TEX_INPUT = /[\\{}$\r\n]/;

export async function equation(source: string, host: HTMLElement) {
  if (!source.trim() || source.length > 320 || TEX_INPUT.test(source))
    throw new Error('Invalid equation');
  const [{ mhchemParser }, { default: katex }] = await Promise.all([
    import('mhchemparser/esm/mhchemParser.js'),
    import('katex'),
  ]);
  const tex = mhchemParser
    .toTex(source, 'ce')
    .replaceAll('\\longrightleftharpoons', '\\rightleftharpoons');
  katex.render(tex, host, {
    displayMode: true,
    maxExpand: 1000,
    throwOnError: true,
    trust: false,
  });
  return tex;
}

export function drawSVG(source: string, signal: AbortSignal) {
  return new Promise<string>((resolve, reject) => {
    const worker = new Worker(
      new URL('./structure.worker.ts', import.meta.url),
      { type: 'module' }
    );
    const stop = () => {
      clearTimeout(timer);
      worker.terminate();
      signal.removeEventListener('abort', cancel);
    };
    function cancel() {
      stop();
      reject(new Error('Drawing cancelled or timed out'));
    }
    const timer = setTimeout(cancel, 15_000);
    signal.addEventListener('abort', cancel, { once: true });
    worker.onmessage = ({ data }: MessageEvent<string | null>) => {
      stop();
      if (data) resolve(data);
      else reject(new Error('Invalid structure'));
    };
    worker.onerror = cancel;
    worker.postMessage(source);
  });
}

// Decode as an image, never inject the generated SVG into the editor.
export async function structure(source: string, signal: AbortSignal) {
  const svg = await drawSVG(source, signal);
  const url = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }));
  const img = new Image();
  try {
    img.alt = m.chem_structure();
    img.className = 'size-full object-contain';
    img.src = url;
    await img.decode();
    return img;
  } finally {
    URL.revokeObjectURL(url);
  }
}

const STILL_WIDTH = 1440;

export async function picture(input: HTMLImageElement | HTMLCanvasElement) {
  const canvas = document.createElement('canvas');
  canvas.width = STILL_WIDTH;
  canvas.height = canvas.width / 2;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('No 2D context');
  ctx.fillStyle = 'white';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(input, 0, 0, canvas.width, canvas.height);
  // Keep the input lossless until the destination's image worker compresses it.
  const png = await new Promise<Blob | null>((ok) =>
    canvas.toBlob(ok, 'image/png')
  );
  if (!png) throw new Error('Cannot capture drawing');
  return new File([png], 'structure.png', { type: 'image/png' });
}

export async function showModel(
  host: HTMLElement,
  raw: string,
  signal: AbortSignal,
  pose?: number[]
) {
  const model = modelSource(raw);
  const { createViewer } = await import('3dmol');
  signal.throwIfAborted();
  let viewer: GLViewer | undefined;
  try {
    viewer = createViewer(host, {
      backgroundColor: 'white',
      minimumZoomToDistance: 1.8,
    });
    const mol = viewer.addModel(model.data, model.format, { keepH: true });
    const atoms = mol.selectedAtoms({});
    if (!atoms.length || atoms.length > 2000)
      throw new Error('Invalid model size');
    const ribbon =
      model.format === 'pdb' &&
      atoms.some((a) => a.atom === 'CA' && a.elem === 'C');
    if (ribbon) {
      viewer.setStyle({}, { cartoon: { color: 'spectrum' } });
    } else {
      viewer.setStyle({}, { sphere: { scale: 0.25 }, stick: { radius: 0.1 } });
      viewer.setStyle(
        { elem: 'H' },
        {
          sphere: { color: 0xc9_d5_ec, scale: 0.24 },
          stick: { color: 0x9b_ad_c5, radius: 0.09 },
        }
      );
    }
    viewer.zoomTo();
    if (pose?.length === 8 && pose.every(Number.isFinite)) viewer.setView(pose);
    else if (!ribbon) {
      viewer.rotate(22, 'x');
      viewer.rotate(-15, 'y');
    }
    viewer.render();
    const gl = viewer;
    const canvas = host.querySelector('canvas');
    if (!canvas) throw new Error('No model canvas');
    const resize = new ResizeObserver(() => {
      gl.resize();
      gl.render();
    });
    resize.observe(host);
    signal.addEventListener(
      'abort',
      () => {
        resize.disconnect();
        gl.destroy();
      },
      { once: true }
    );
    // Export at the saved resolution even on a narrow phone.
    const capture = () => {
      const ratio = canvas.width / host.offsetWidth;
      if (
        (canvas.width < STILL_WIDTH || canvas.width !== 2 * canvas.height) &&
        ratio > 0
      ) {
        const w = Math.ceil(STILL_WIDTH / ratio / 2) * 2;
        gl.setWidth(w)
          .setHeight(w / 2)
          .render();
      }
      return canvas;
    };
    return {
      canvas,
      capture,
      data: model.data,
      pose: () => gl.getView() as number[],
    };
  } catch (e) {
    viewer?.destroy();
    throw e;
  }
}
