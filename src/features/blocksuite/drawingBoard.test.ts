import { readFileSync } from 'node:fs';
import { measureTextInDOM } from '@blocksuite/affine/gfx/text';
import {
  makeDeepOptional,
  NodePropsSchema,
} from '@blocksuite/affine/shared/utils';
import type { GfxBlockElementModel } from '@blocksuite/affine/std/gfx';
import { expect, it, vi } from 'vitest';
import type { z } from 'zod';
import { decodePicture, inPicture, remeasureOnFonts } from './boardDone';

// Every edit on the canvas records its props against these, with only the props it
// changed, so a required key throws on a stroke, shape, label or note.
it('accepts a partial edit of every kind of element', () => {
  const schema = makeDeepOptional(
    NodePropsSchema
  ) as z.ZodOptional<z.ZodObject>;
  for (const kind of Object.values(schema._def.innerType.shape)) {
    expect((kind as z.ZodType).safeParse({ xywh: '[0,0,1,1]' }).success).toBe(
      true
    );
  }
});

// Done leaves out a note shown in the page only: html2canvas copies it as
// nothing, and drawing a copy of no height throws.
it("leaves a page-only note out of Done's picture", () => {
  const note = (displayMode: string) =>
    ({
      flavour: 'affine:note',
      props: { displayMode },
    }) as unknown as GfxBlockElementModel;
  expect(inPicture(note('doc'))).toBe(false);
  expect(inPicture(note('both'))).toBe(true);
  expect(inPicture(note('edgeless'))).toBe(true);
});

// A board measures text in the DOM at the font's own line spacing (local change
// 94), and again once its faces load (93): a measurement taken with the
// fallback face is not kept.
it('measures text again once faces load, at their own line spacing', () => {
  // A page that lays every element out `height` tall.
  let height = 10;
  const lineHeights: string[] = [];
  const element = (tag: string) => ({
    append: () => undefined,
    getBoundingClientRect(this: { style: CSSStyleDeclaration }) {
      if (tag === 'div') lineHeights.push(this.style.lineHeight);
      return { height } as DOMRect;
    },
    innerText: '',
    remove: () => undefined,
    style: {} as CSSStyleDeclaration,
  });
  vi.stubGlobal('document', {
    body: { append: () => undefined },
    createElement: element,
  });
  const redraw = vi.fn();
  try {
    const measure = () =>
      measureTextInDOM('blocksuite:surface:Lora', 17, '600').lineHeight;
    expect(measure()).toBe(10);
    height = 20;
    expect(measure()).toBe(10);
    remeasureOnFonts(redraw)();
    expect(redraw).toHaveBeenCalledOnce();
    expect(measure()).toBe(20);
    expect(lineHeights).toEqual(['normal', 'normal']);
  } finally {
    vi.unstubAllGlobals();
  }
});

// A corner resize sets a new size every frame (local change 91): each size is
// measured once, the board's own sizes stay kept, and the cache keeps only the
// 1,024 sizes used last.
it('measures each size once and keeps only the sizes used last', () => {
  const measured: string[] = [];
  vi.stubGlobal('document', {
    body: { append: () => undefined },
    createElement: (tag: string) => ({
      append: () => undefined,
      getBoundingClientRect(this: { style: CSSStyleDeclaration }) {
        if (tag === 'div') measured.push(this.style.fontSize);
        return { height: 10 } as DOMRect;
      },
      innerText: '',
      remove: () => undefined,
      style: {} as CSSStyleDeclaration,
    }),
  });
  try {
    const measure = (size: number) =>
      measureTextInDOM('blocksuite:surface:Kalam', size, '400');
    // Each frame draws the board's 16px text and the label being resized.
    for (let frame = 0; frame < 1100; frame++) {
      measure(16);
      measure(20 + frame / 7);
    }
    expect(measured.filter((size) => size === '16px')).toHaveLength(1);
    expect(measured).toHaveLength(1101);
    // The resize's last 1,023 sizes are kept beside the board's own; its
    // first are gone.
    measure(20 + 1099 / 7);
    measure(20 + 77 / 7);
    expect(measured).toHaveLength(1101);
    measure(20);
    expect(measured).toHaveLength(1102);
  } finally {
    vi.unstubAllGlobals();
  }
});

// A canvas picture whose header reads and whose body is broken (the renderer's
// `broken.png`) draws as a missing one, so Done saves (994a6f492, Epo
// 2026-12-10), as the renderer draws its missing-picture box. The browser's
// decoder is stood in for by Chrome's refusal of that file.
it("takes a picture that won't decode as a missing one", async () => {
  const broken = new Blob(
    [
      readFileSync(
        new URL(
          '../../../collaboration-rs/crates/picture/fixtures/broken.png',
          import.meta.url
        )
      ),
    ],
    { type: 'image/png' }
  );
  const bitmap = { close: () => undefined };
  vi.stubGlobal('createImageBitmap', (file: Blob) =>
    file === broken
      ? Promise.reject(
          new DOMException(
            'The source image could not be decoded.',
            'InvalidStateError'
          )
        )
      : Promise.resolve(bitmap)
  );
  try {
    expect(await decodePicture(broken)).toBeNull();
    expect(await decodePicture(new Blob(['x'], { type: 'image/png' }))).toBe(
      bitmap
    );
  } finally {
    vi.unstubAllGlobals();
  }
});
