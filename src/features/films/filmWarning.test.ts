import { expect, it } from 'vitest';
import { filmWarning } from './filmWarning';

// Epo 2026-12-23, "Warn before deleting": the quiz by name, and what its
// members will see.
it('names the graded quizzes that show the film', () => {
  expect(filmWarning(undefined)).toBeUndefined();
  expect(filmWarning([])).toBeUndefined();
  expect(filmWarning(['Cell structure test'])).toBe(
    'The graded quiz "Cell structure test" shows this film. Members will see "This film can\'t be shown" in its place until you restore it.'
  );
  expect(filmWarning(['Cells', 'Waves'], { movesTo: 'Chemistry' })).toBe(
    'The graded quizzes "Cells" and "Waves" show this film. Members will see "This film can\'t be shown" in its place once it moves to Chemistry.'
  );
  expect(filmWarning([''], { selected: true })).toContain(
    'A graded quiz shows a selected film.'
  );
});
