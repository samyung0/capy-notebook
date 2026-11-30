import type { SlideDisplayList } from '@betteroffice/pptx';
import { describe, expect, it, vi } from 'vitest';
import { filmPictureAt } from './slideFilms';

vi.stubGlobal('window', {
  location: {
    origin: 'https://office.test',
    search: '?parentOrigin=https://app.test',
  },
});
const film = 'https://app.test/files/f_1';
const picture = {
  h: 90,
  kind: 'image' as const,
  link: film,
  name: 'Film',
  objectId: 1,
  shapeId: 'slide:0:256:shape:4',
  w: 160,
  x: 100,
  y: 50,
};
const slide = (...primitives: object[]) =>
  ({ height: 540, primitives, width: 960 }) as unknown as SlideDisplayList;

describe('slide film pictures', () => {
  it("finds the slide's own plain picture linked to a film", () => {
    expect(filmPictureAt(slide(picture), 150, 90)).toBe(picture);
    const opaque = { ...picture, effects: [{ amount: 1, kind: 'alpha' }] };
    expect(filmPictureAt(slide(opaque), 150, 90)).toBe(opaque);
  });

  it('leaves pictures that do not play as pictures', () => {
    for (const other of [
      { link: 'https://elsewhere.test/files/f_1' },
      { shapeId: 'layout:2:shape:4' },
      { transform: { rotationDeg: 15 } },
      { crop: { left: 0.1 } },
      { tile: { scaleX: 1, scaleY: 1 } },
      { effects: [{ kind: 'grayscale' }] },
    ])
      expect(
        filmPictureAt(slide({ ...picture, ...other }), 150, 90)
      ).toBeNull();
    expect(filmPictureAt(slide(picture), 20, 20)).toBeNull();
  });
});
