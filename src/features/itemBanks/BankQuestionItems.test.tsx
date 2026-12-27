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
  number: 7,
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
  const alerts = host.querySelectorAll('[role="alert"]').length;
  await act(async () => root.unmount());
  return { alerts, text };
};

// Epo 2026-12-21 ("Show the error", "Own card message"): a calculated bank
// question shows its first example, and one whose template cannot be
// computed says it can't be shown, as plain text, never its stored example.
it("shows a calculated question's first example, or that it can't", async () => {
  const calculated = calculate(garden()).apply(blankQuestion());
  const [part] = calculated.parts;
  const stored = part.blocks[0]?.type === 'text' ? part.blocks[0].text : '';
  const card = (await shown(calculated)).text;
  expect(card).toContain(stored);
  // Its number in the bank, beside the title.
  expect(card).toContain('7.');
  const broken = {
    ...calculated,
    parts: [
      { ...part, calculation: part.calculation?.replace('"answers"', '"x"') },
    ],
  };
  const { alerts, text } = await shown(broken);
  expect(text).toContain(m.calc_cannot_show());
  expect(text).not.toContain(stored);
  expect(alerts).toBe(0);
});
