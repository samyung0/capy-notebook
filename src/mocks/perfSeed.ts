/** Fixture identity for the editor performance harness (bench/editor).
 *
 * The near-limit document itself is the shared load-test note built by
 * `noteContent/loadTest.ts` — a ~2MB, feature-mixed document sized against the
 * real material limits — so the harness measures the same worst case the rest
 * of the app is load-tested against instead of a second, private generator.
 * Only the tiny baseline note lives here, because a one-paragraph document has
 * nothing to share.
 *
 * Kept free of runtime imports: the perf specs also import this module for the
 * ids, and the Playwright project cannot resolve the `@/` alias. Type-only
 * imports are erased by both Vite and Playwright's transpiler.
 */

export const PERF_WORKSPACE_ID = 'ws_bio';

/** Seeded by `VITE_LOAD_TEST_SEED`. */
export const PERF_LARGE_NOTE = {
  id: 'mat_note_bio_load_test',
  readyText: 'Load test — near 2MB feature soup',
  title: 'Load test — near 2MB feature soup',
} as const;

export const PERF_SMALL_NOTE = {
  id: 'mat_perf_small',
  readyText: 'Baseline note for typing latency.',
  title: 'Perf probe — baseline note',
} as const;

/** A note with 150 images between paragraphs, as the gateway bench's heavy
 * user holds (bench/gateway/reports/2026-12-01-browser-request-rates.md): its
 * images resolve as they near the screen. */
export const PERF_IMAGE_NOTE = {
  id: 'mat_perf_images',
  images: 150,
  title: 'Perf probe — 150 images',
} as const;

/** The image note's asset ids, each seeded as its own picture. */
export const perfImageAssetId = (index: number) => `asset_perf_image_${index}`;

interface PerfNode {
  children?: PerfNode[];
  id?: string;
  text?: string;
  type?: string;
  [key: string]: unknown;
}

export interface PerfDocument {
  schemaVersion: 1;
  value: PerfNode[];
}

export function buildSmallPerfDocument(): PerfDocument {
  return {
    schemaVersion: 1,
    value: [
      {
        children: [{ text: PERF_SMALL_NOTE.readyText }],
        id: 'perf_1',
        type: 'p',
      },
    ],
  };
}

export function buildImagePerfDocument(): PerfDocument {
  return {
    schemaVersion: 1,
    value: Array.from({ length: PERF_IMAGE_NOTE.images }, (_, index) => [
      {
        children: [
          { text: `Figure ${index + 1} shows one stage of the cycle.` },
        ],
        id: `perf_image_p_${index}`,
        type: 'p',
      },
      {
        assetId: perfImageAssetId(index),
        children: [{ text: '' }],
        id: `perf_image_${index}`,
        type: 'img',
      },
    ]).flat(),
  };
}
