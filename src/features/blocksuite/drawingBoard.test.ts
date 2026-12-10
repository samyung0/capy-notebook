import { measureTextInDOM } from '@blocksuite/affine/gfx/text';
import {
  makeDeepOptional,
  NodePropsSchema,
} from '@blocksuite/affine/shared/utils';
import type { GfxBlockElementModel } from '@blocksuite/affine/std/gfx';
import { expect, it, vi } from 'vitest';
import type { z } from 'zod';
import { inPicture, remeasureOnFonts } from './boardDone';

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
