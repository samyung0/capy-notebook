import { expect, it } from 'vitest';
import type { Question, Topic } from '@/api/types';
import { bankCopy, topicTag } from './AddToBankItem';

const question = {
  id: 'q1',
  labels: 'letters',
  layout: 'paper',
  parts: [
    {
      answer: { accepted: ['water'], type: 'short' },
      blocks: [{ text: 'Name the solvent.', type: 'text' }],
      id: 'p1',
      marks: 1,
      solution: [],
    },
  ],
  stem: [],
} satisfies Question;
const topic = (id: string, name: string) =>
  ({
    description: '',
    fileIds: [],
    id,
    name,
    order: 0,
    workspaceId: 'ws_bio',
  }) satisfies Topic;

// A bank knows no class's topics: each becomes a tag of its name, once
// whatever its case, cut to a tag's length, at most ten.
it('turns the topics into tags', () => {
  const topics = [
    topic('tp_cells', 'Cells, tissues'),
    topic('tp_dna', 'DNA'),
    topic('tp_dna2', 'dna'),
    ...Array.from({ length: 12 }, (_, i) => topic(`tp_${i}`, `Topic ${i}`)),
  ];
  const copy = bankCopy(
    { ...question, topicIds: topics.map((t) => t.id) },
    topics
  );
  expect(copy.question).toEqual(question);
  expect(copy.tags).toEqual([
    'Cells tissues',
    'DNA',
    ...Array.from({ length: 8 }, (_, i) => `Topic ${i}`),
  ]);
  expect(topicTag('x'.repeat(60))).toHaveLength(35);
  // Cut by whole characters: an emoji that does not fit is left out whole.
  expect(topicTag(`${'x'.repeat(34)}🧬`)).toBe('x'.repeat(34));
});
