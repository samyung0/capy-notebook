import { describe, expect, it } from 'vitest';
import type { MemberProgress, SummaryTopic } from '@/api/types';
import { classTopics, sortMembers } from './membersRows';

const topic = (
  topicId: string,
  label: SummaryTopic['label']
): SummaryTopic => ({
  asked: 3,
  group: 'topic',
  label,
  partial: 0,
  right: 1,
  topicId,
  unattempted: 0,
  wrong: 2,
});

const member = (
  name: string,
  over: Partial<MemberProgress> = {}
): MemberProgress => ({
  assigned: 4,
  done: 4,
  missing: 0,
  name,
  practiceWeek: 0,
  questionAttempts: 14,
  questionsAttempted: 10,
  topics: [],
  userId: name,
  ...over,
});

describe('sortMembers', () => {
  it('sorts by a column, members without its value last', () => {
    const list = [
      member('Ben', { overall: 0.88 }),
      member('Cara', {
        overall: 0.76,
        topics: [topic('a', 'proficient'), topic('b', 'mastered')],
      }),
      member('Eve'),
      member('Gus', { overall: 0.53, topics: [topic('a', 'proficient')] }),
    ];
    const names = (sorted: typeof list) => sorted.map((m) => m.name);
    expect(names(sortMembers(list, 'assignments', true))).toEqual([
      'Gus',
      'Cara',
      'Ben',
      'Eve',
    ]);
    expect(names(sortMembers(list, 'mastery', false))).toEqual([
      'Cara',
      'Gus',
      'Ben',
      'Eve',
    ]);
    expect(names(sortMembers(list, 'name', false))).toEqual([
      'Gus',
      'Eve',
      'Cara',
      'Ben',
    ]);
  });
});

it('counts each viewer once per topic, including students without a standing', () => {
  const [column] = classTopics(
    [
      member('A', { topics: [topic('a', 'needs_practice')] }),
      member('B'),
      member('C', { topics: [topic('a', 'mastered')] }),
    ],
    [{ group: 'topic', questions: 4, topicId: 'a' }]
  );
  expect(column.counts).toMatchObject({
    mastered: 1,
    needs_practice: 1,
    not_started: 1,
  });
  expect(column.byMember.get('A')?.right).toBe(1);
});
