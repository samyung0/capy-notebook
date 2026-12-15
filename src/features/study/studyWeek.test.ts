import { expect, it } from 'vitest';
import type { LearningWorkspace } from '@/api/types';
import { defaultCover } from '@/lib/coverArt';
import { bookStyles, studyWeek } from './studyWeek';

const workspace = (
  workspaceId: string,
  coverColor?: string
): LearningWorkspace => ({
  coverColor,
  iconId: 'waves-01',
  items: 12,
  labels: [],
  name: workspaceId,
  tried: 3,
  workspaceId,
});

it('places practice on the last seven local dates, including the start and end of the week', () => {
  const bio = workspace('bio');
  const at = (date: number, hour: number) =>
    new Date(2026, 2, date, hour, 0).toISOString();
  bio.recentSessions = [
    { at: at(9, 23), kind: 'quiz' },
    { at: at(9, 0), kind: 'flashcards' },
    { at: at(3, 0), kind: 'revision' },
    { at: at(2, 23), kind: 'quiz' },
  ];
  const week = studyWeek([bio], new Date(2026, 2, 9, 23, 55));
  expect(week.map((d) => d.books.length)).toEqual([1, 0, 0, 0, 0, 0, 2]);
  expect(week[6].books.map((book) => book.kind)).toEqual([
    'flashcards',
    'quiz',
  ]);
});
it('uses the default cover hue and distinguishes matching covers across list reorders', () => {
  const a = workspace('a');
  const b = workspace('b', defaultCover('a').color);
  const styles = bookStyles([a, b]);
  expect(styles.get('a')?.color).toContain(b.coverColor);
  expect(styles.get('b')?.spine).not.toBe(styles.get('a')?.spine);
  expect(styles.get('b')?.color).not.toBe(styles.get('a')?.color);
  expect(bookStyles([b, a])).toEqual(styles);
});
