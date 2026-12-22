import { expect, it } from 'vitest';
import type { ItemBank } from '@/api/types';
import { m } from '@/i18n';
import { bankFieldsSchema } from './BankFormDialog';
import { sortBanks } from './BankRows';
import { bankName, bankNote, filmsLeftOut, writableBanks } from './bankText';

const bank = (id: string, role: ItemBank['role'], extra = {}): ItemBank => ({
  count: 0,
  description: '',
  id,
  isDefault: false,
  name: id,
  owner: { id: 'u_lee', name: 'Ms Lee' },
  privacy: 'private',
  publicOnly: false,
  role,
  shares: [],
  updatedAt: '2026-12-01T10:00:00Z',
  ...extra,
});

// Copy to bank, Move to bank and Add to bank offer the caller's banks, then
// those shared with them to edit, never the bank the questions are in.
it('groups the banks the caller may add to', () => {
  const banks = [
    bank('mine', 'owner'),
    bank('here', 'owner'),
    bank('edits', 'editor'),
    bank('views', 'viewer'),
  ];
  expect(writableBanks(banks, 'here')).toEqual({
    mine: [banks[0]],
    shared: [banks[2]],
  });
});

// A default bank has no name: the caller's own is My bank, anyone else's is
// named by its owner.
it('names default banks by whose they are', () => {
  expect(bankName(bank('d', 'owner', { isDefault: true, name: '' }))).toBe(
    m.bank_my_bank()
  );
  expect(bankName(bank('d', 'viewer', { isDefault: true, name: '' }))).toBe(
    m.bank_default_of({ name: 'Ms Lee' })
  );
  // Explore lists banks with no role: a default one is its author's.
  expect(
    bankName({ isDefault: true, name: '', owner: { name: 'Ms Lee' } })
  ).toBe(m.bank_default_of({ name: 'Ms Lee' }));
});

// The list names whom an owner's bank reaches, and what anyone else may do.
it('notes who a bank reaches', () => {
  expect(
    bankNote(
      bank('b', 'owner', {
        privacy: 'link',
        shares: [
          { iconId: '', name: 'Biology 101', role: 'editor', workspaceId: 'w' },
        ],
      })
    )
  ).toBe(`${m.bank_shared_with({ names: 'Biology 101' })} · ${m.share_link()}`);
  expect(bankNote(bank('b', 'owner', { privacy: 'public' }))).toBe(
    m.share_public()
  );
  expect(bankNote(bank('b', 'editor'))).toBe(m.share_can_edit());
});

it('sorts by a column either way', () => {
  const banks = [
    bank('b', 'owner', { count: 3 }),
    bank('a', 'owner', { count: 9 }),
  ];
  expect(
    sortBanks(banks, { ascending: true, sort: 'name' }).map((row) => row.id)
  ).toEqual(['a', 'b']);
  expect(
    sortBanks(banks, { ascending: false, sort: 'questions' }).map(
      (row) => row.count
    )
  ).toEqual([9, 3]);
});

// New bank and Edit details hold the server's limits.
it('holds a bank name and description to their limits', () => {
  const named = bankFieldsSchema(true);
  expect(named.safeParse({ description: '', name: 'Cells' }).success).toBe(
    true
  );
  expect(named.safeParse({ description: '', name: '   ' }).success).toBe(false);
  expect(
    named.safeParse({ description: '', name: 'x'.repeat(81) }).success
  ).toBe(false);
  expect(
    named.safeParse({ description: 'x'.repeat(501), name: 'Cells' }).success
  ).toBe(false);
  // My bank keeps its name; only its description is checked.
  expect(
    bankFieldsSchema(false).safeParse({ description: '', name: '' }).success
  ).toBe(true);
});

// A copy says which films were over the caller's file limit (Epo 2026-12-23);
// one that is gone goes unsaid, as its question already shows it.
it('counts the films a copy left out as too large', () => {
  const limitBytes = 10 * 1024 * 1024;
  const big = { assetId: 'f_1', limitBytes, questionId: 'bq_1' };
  const gone = { assetId: 'f_2', questionId: 'bq_1' };
  expect(filmsLeftOut([gone])).toBeUndefined();
  expect(filmsLeftOut([big, gone, big])).toBe(m.bank_film_left_out({ mb: 10 }));
  expect(filmsLeftOut([big, { ...big, assetId: 'f_3' }])).toBe(
    m.bank_films_left_out({ count: 2, mb: 10 })
  );
});
