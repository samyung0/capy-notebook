import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import type { CoverConfig } from '@/api/types';
import { WorkspaceCardFace } from '@/components/app/WorkspaceCardFace';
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

const workspaceCardOrder = /Kate Malone.*Biology 101.*1 file.*#Cells.*Private/;

it('puts the workspace owner above the title, file count and tags', () => {
  const html = renderToStaticMarkup(
    <WorkspaceCardFace
      ownerId="ws_1"
      workspace={{
        author: { avatarUrl: '/icons/waves-01.svg', name: 'Kate Malone' },
        fileCount: 1,
        name: 'Biology 101',
        privacy: 'private',
        tags: [{ value: 'Cells' }],
      }}
    />
  );
  expect(html).toContain('src="/icons/waves-01.svg"');
  expect(html).toMatch(workspaceCardOrder);
});
