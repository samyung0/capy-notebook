import { expect, it } from 'vitest';
import type { CoverConfig } from '@/api/types';
import {
  ABSTRACT_PATTERNS,
  coverPaint,
  coverPatch,
  defaultCover,
  defaultPattern,
  focalPosition,
  hexColor,
  shownCover,
} from './coverArt';

const SVG_URL = /^url\(["']data:image\/svg\+xml[,;]/;
// A raw & or < in text breaks the whole image, as the latin glyph set's & once did.
const RAW_AMPERSAND = /&(?!#\d+;|[a-z]+;)/;

it('draws every cover style and escapes text inside the SVG', () => {
  const color = '#7866cf';
  const covers: CoverConfig[] = [
    ...ABSTRACT_PATTERNS.map((pattern) => ({
      color,
      pattern,
      style: 'abstract' as const,
    })),
    { color, kind: 'latin', style: 'symbols' },
    { color, kind: 'kana', style: 'doodles' },
    { color, style: 'shelf' },
    { color: '#fbf9f3', kind: 'math', line: 'Q&A <1>', style: 'paper' },
    { color, style: 'type' },
    { color, pattern: 'hexagons', style: 'geo' },
    { color, pattern: 'graphPaper', style: 'hero' },
  ];
  for (const cover of covers) {
    const { image } = coverPaint('exam', 'A&B <x>', cover);
    expect(image).toMatch(SVG_URL);
    const svg = decodeURIComponent(image);
    expect(svg).not.toMatch(RAW_AMPERSAND);
    expect(svg).not.toContain('<x>');
  }
});

const image: CoverConfig = {
  asset: 'asset_1',
  color: '#2a78d6',
  imageUrl: 'https://bucket.example/cover.webp',
  style: 'image',
  x: 0.5,
  y: 0.125,
};

it('crops an image cover around its focal point', () => {
  expect(focalPosition(0, 1)).toBe('0% 100%');
  expect(focalPosition(1 / 3, 0.125)).toBe('33.3% 12.5%');
  expect(coverPaint('bank', 'Bank', image)).toMatchObject({
    color: '#2a78d6',
    light: false,
    photo: { position: '50% 12.5%', src: image.imageUrl },
  });
});

it('shows a cover unless its image is gone', () => {
  const { imageUrl: _gone, ...lost } = image;
  const style: CoverConfig = { color: '#7866cf', style: 'type' };
  expect(shownCover(image)).toBe(image);
  expect(shownCover(style)).toBe(style);
  expect(shownCover(lost)).toBeUndefined();
});

it('writes a cover without its read link, and none as clearCover', () => {
  const { imageUrl: _link, ...stored } = image;
  expect(coverPatch(image)).toEqual({ cover: stored });
  expect(coverPatch(null)).toEqual({ clearCover: true });
});

it('stores a sampled colour as #rrggbb', () => {
  expect(hexColor(20, 112, 138)).toBe('#14708a');
});

it('keeps a pattern per item across renames and varies artwork with Shuffle', () => {
  expect(['bank', 'quiz_1', 'cards'].map(defaultPattern)).toEqual([
    'arches',
    'orbit',
    'steps',
  ]);
  const cover: CoverConfig = {
    color: '#7866cf',
    pattern: 'arches',
    style: 'abstract',
  };
  const art = coverPaint('ws1', 'First', cover);
  expect(coverPaint('ws1', 'Renamed', cover)).toEqual(art);
  expect(coverPaint('ws1', 'First', { ...cover, seed: 'abc' }).image).not.toBe(
    art.image
  );
});

it('uses a stable abstract cover and varies its colour per item', () => {
  const art = defaultCover('abc');
  expect(art.style).toBe('abstract');
  expect(defaultCover('abc')).toEqual(art);
  expect(
    new Set(['abc', 'def', 'ghi'].map((id) => defaultCover(id).color)).size
  ).toBeGreaterThan(1);
});

it('paints flat colours without artwork or a shade', () => {
  for (const color of ['#ffffff', '#000000']) {
    expect(coverPaint('id', 'Title', { color, style: 'flat' })).toMatchObject({
      color,
      image: 'none',
      light: color === '#ffffff',
      shade: false,
    });
  }
});
