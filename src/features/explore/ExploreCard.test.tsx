import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import type { CoverConfig } from '@/api/types';
import { ExploreCardFace, type ExploreFace } from './ExploreCard';

const quiz: ExploreFace = {
  author: { name: 'Mr Chan' },
  id: 'pub_qz_1',
  kind: 'quiz',
  line: 'Quiz · 20 questions',
  name: 'Quadratic functions mock test',
  preview: {
    first: { options: ['2', '4'], stem: 'Solve x² = 4', type: 'mcq' },
    kind: 'quiz',
    questionCount: 20,
  },
};
const image: CoverConfig = {
  asset: 'asset_cover_waves',
  color: '#14708a',
  imageUrl: 'https://bucket.example/waves.webp',
  style: 'image',
  x: 0.25,
  y: 0.6,
};

it('shows only an image cover, cropped around its focal point', () => {
  const html = renderToStaticMarkup(
    <ExploreCardFace face={{ ...quiz, cover: image }} />
  );
  expect(html).toContain('src="https://bucket.example/waves.webp"');
  expect(html).toContain('object-position:25% 60%');
  expect(html).not.toContain('Solve x² = 4');
});

it('shows the default look while there is no cover or its image is gone', () => {
  const { imageUrl: _gone, ...lost } = image;
  for (const cover of [undefined, lost]) {
    const html = renderToStaticMarkup(
      <ExploreCardFace face={{ ...quiz, cover }} />
    );
    expect(html).toContain('Solve x² = 4');
    expect(html).not.toContain('<img');
  }
});
