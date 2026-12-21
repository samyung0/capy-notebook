import { parseHTML } from 'linkedom';
import { expect, it, vi } from 'vitest';
import type { ItemBankQuestion } from '@/api/types';
import { blankQuestion } from '@/features/questions/types';
import { calculate, garden } from '@/features/quizzes/calculation';
import { getLocale, m } from '@/i18n';

getLocale();
const { document, window } = parseHTML(
  '<!doctype html><html><body><div id="root"></div></body></html>'
);
Object.assign(globalThis, { document, IS_REACT_ACT_ENVIRONMENT: true, window });
vi.mock('@tanstack/react-router', () => ({ useNavigate: () => vi.fn() }));
// linkedom has no IntersectionObserver: the card's preview draws at once.
vi.mock('@/lib/useNear', () => ({ useNear: () => true }));

const { act } = await import('react');
const { createRoot } = await import('react-dom/client');
const { BankQuestionCard } = await import('./BankQuestionItems');

const item = (question: ItemBankQuestion['question']): ItemBankQuestion => ({
  createdAt: '2026-12-21T10:00:00Z',
  id: 'bq1',
  question,
  tags: [],
  updatedAt: '2026-12-21T10:00:00Z',
});

const shown = async (question: ItemBankQuestion['question']) => {
  const host = document.createElement('div');
  const root = createRoot(host);
  await act(async () =>
    root.render(
      <BankQuestionCard
        item={item(question)}
        onOpen={() => {}}
        selected={false}
      />
    )
  );
  const text = host.textContent ?? '';
  await act(async () => root.unmount());
  return text;
};

// Epo 2026-12-21 ("Show the error"): a calculated bank question shows its
// first example, and one whose template cannot be computed the calculated
// form's error, never its stored example.
it("shows a calculated question's first example, or the form's error", async () => {
  const calculated = calculate(garden()).apply(blankQuestion());
  const [part] = calculated.parts;
  const stored = part.blocks[0]?.type === 'text' ? part.blocks[0].text : '';
  expect(await shown(calculated)).toContain(stored);
  const broken = {
    ...calculated,
    parts: [
      { ...part, calculation: part.calculation?.replace('"answers"', '"x"') },
    ],
  };
  const text = await shown(broken);
  expect(text).toContain(m.calc_invalid());
  expect(text).not.toContain(stored);
});
