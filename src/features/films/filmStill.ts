/** A slide still's long side at most, px. */
export const STILL_MAX_SIDE = 1920;

/** What a shown film draws: its <video>, the poster of a resting drawn film,
 * else its WebGPU canvas (which reads back the picture it last showed). */
async function shownFrame(
  root: HTMLElement
): Promise<HTMLVideoElement | HTMLImageElement> {
  const video = root.querySelector('video');
  if (video) return video;
  const poster = root.querySelector<HTMLImageElement>('img[src^="data:"]');
  const canvas = root.querySelector('canvas');
  const src = poster?.src ?? canvas?.toDataURL();
  if (!src) throw new Error('No film frame to capture');
  const image = new Image();
  image.src = src;
  await image.decode();
  return image;
}

const sizeOf = (source: HTMLVideoElement | HTMLImageElement) =>
  source instanceof HTMLVideoElement
    ? [source.videoWidth, source.videoHeight]
    : [source.naturalWidth, source.naturalHeight];

/**
 * Insert › Manim film's still: the frame the picker shows, as a JPEG at most
 * STILL_MAX_SIDE on its long side, with a play circle drawn in so the deck
 * reads as a film in PowerPoint too (mock section 4).
 */
export async function captureStill(root: HTMLElement): Promise<Blob> {
  const source = await shownFrame(root);
  const [width = 0, height = 0] = sizeOf(source);
  if (!(width && height)) throw new Error('No film frame to capture');
  const scale = Math.min(1, STILL_MAX_SIDE / Math.max(width, height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(width * scale);
  canvas.height = Math.round(height * scale);
  const context = canvas.getContext('2d');
  if (!context) throw new Error('No canvas to capture into');
  context.drawImage(source, 0, 0, canvas.width, canvas.height);
  drawPlayCircle(context, canvas.width, canvas.height);
  return new Promise((resolve, reject) =>
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error('Encoding failed'))),
      'image/jpeg',
      0.9
    )
  );
}

function drawPlayCircle(
  context: CanvasRenderingContext2D,
  width: number,
  height: number
) {
  const r = Math.min(width, height) * 0.09;
  const [x, y] = [width / 2, height / 2];
  context.fillStyle = 'rgba(0, 0, 0, 0.55)';
  context.beginPath();
  context.arc(x, y, r, 0, Math.PI * 2);
  context.fill();
  // a ring, so it reads on a dark film too
  context.strokeStyle = 'rgba(255, 255, 255, 0.9)';
  context.lineWidth = Math.max(2, r * 0.08);
  context.stroke();
  context.fillStyle = '#fff';
  context.beginPath();
  context.moveTo(x - r * 0.32, y - r * 0.45);
  context.lineTo(x + r * 0.5, y);
  context.lineTo(x - r * 0.32, y + r * 0.45);
  context.closePath();
  context.fill();
}
