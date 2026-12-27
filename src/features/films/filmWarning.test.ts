import { expect, it } from 'vitest';
import { filmWarning } from './filmWarning';

// Epo 2026-12-24, "warn for any item": the person's own items by title, the
// rest as private files.
it('names where a film is shown', () => {
  expect(filmWarning(undefined)).toBeUndefined();
  expect(filmWarning({ others: 0, titles: [] })).toBeUndefined();
  expect(filmWarning({ others: 1, titles: ['Waves'] })).toBe(
    'Shown in "Waves" and 1 private file. Readers will see "This film can\'t be shown" in its place until you restore it.'
  );
  expect(filmWarning({ others: 2, titles: [] })).toContain(
    'Shown in 2 private files.'
  );
  expect(filmWarning({ others: 0, titles: ['Waves'] }, 'oneSelected')).toBe(
    'A selected film is shown in "Waves". Readers will see "This film can\'t be shown" in its place until you restore it.'
  );
  expect(filmWarning({ others: 0, titles: ['Waves'] }, 'selected')).toBe(
    'Selected films are shown in "Waves". Readers will see "This film can\'t be shown" in their place until you restore them.'
  );
  expect(
    filmWarning({ others: 0, titles: ['Cells', 'Waves'] }, 'workspace')
  ).toBe(
    'Its films are shown in "Cells" and "Waves". Readers will see "This film can\'t be shown" in their place.'
  );
});
