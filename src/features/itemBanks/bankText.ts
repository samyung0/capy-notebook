import type { ItemBank } from '@/api/types';
import { m } from '@/i18n';

/** A bank's name; the default bank's is My bank. */
export const bankName = (bank: Pick<ItemBank, 'isDefault' | 'name'>) =>
  bank.isDefault ? m.bank_my_bank() : bank.name;

/** "1 question" or "{n} questions". */
export const questionCount = (count: number) =>
  count === 1
    ? m.question_ui_one_question()
    : m.question_ui_question_count({ count });

/** "1 mark" or "{n} marks". */
export const markCount = (count: number) =>
  count === 1 ? m.question_ui_one_mark() : m.question_ui_marks({ count });

/** The banks the caller may add questions to, theirs first, then those
 * shared with them to edit; `except` leaves one out (the bank they are in). */
export function writableBanks(banks: ItemBank[], except?: string) {
  const writable = banks.filter(
    (bank) => bank.id !== except && bank.role !== 'viewer'
  );
  return {
    mine: writable.filter((bank) => bank.role === 'owner'),
    shared: writable.filter((bank) => bank.role === 'editor'),
  };
}

/** Who an owner's bank reaches: the workspaces it is shared with, and its
 * link. */
export function bankSharing(bank: ItemBank): string[] {
  return [
    ...(bank.shares.length > 0
      ? [
          m.bank_shared_with({
            names: bank.shares.map((share) => share.name).join(', '),
          }),
        ]
      : []),
    ...(bank.privacy === 'link' ? [m.share_link()] : []),
  ];
}

/** The note after a bank's name in the list: whom it is shared with for its
 * owner, what the caller may do for everyone else. */
export const bankNote = (bank: ItemBank) =>
  bank.role === 'owner'
    ? bankSharing(bank).join(' · ') || undefined
    : bank.role === 'editor'
      ? m.share_can_edit()
      : m.share_can_view();
