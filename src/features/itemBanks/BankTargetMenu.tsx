import { useState } from 'react';
import { useItemBanks } from '@/api/itemBanks';
import type { ItemBank } from '@/api/types';
import { Button } from '@/components/ui/Button';
import type { IconName } from '@/components/ui/Icon';
import { Menu, type MenuItem } from '@/components/ui/Menu';
import { m } from '@/i18n';
import { BankFormDialog } from './BankFormDialog';
import { bankName, writableBanks } from './bankText';

/**
 * The selection bar's Copy to bank and Move to bank (Epo 2026-12-03, board
 * Picked): a menu of the banks the caller may add to, theirs then those
 * shared with them to edit, and New bank, which makes one and picks it.
 */
export function BankTargetMenu({
  bankId,
  disabled,
  icon,
  label,
  onPick,
}: {
  /** The bank the questions are in, left out of the menu. */
  bankId: string;
  disabled?: boolean;
  icon: IconName;
  label: string;
  onPick: (bank: ItemBank) => void;
}) {
  const { data: banks = [] } = useItemBanks();
  const [creating, setCreating] = useState(false);
  const { mine, shared } = writableBanks(banks, bankId);
  const entry =
    (heading: string) =>
    (bank: ItemBank, i: number): MenuItem => ({
      heading: i === 0 ? heading : undefined,
      icon: 'archive',
      id: bank.id,
      label: bankName(bank),
      onClick: () => onPick(bank),
    });
  return (
    <>
      <Menu
        align="end"
        items={[
          ...mine.map(entry(m.bank_my_banks())),
          ...shared.map(entry(m.bank_shared_with_me())),
          {
            icon: 'plus',
            id: 'new',
            label: m.bank_new(),
            onClick: () => setCreating(true),
            separated: mine.length + shared.length > 0,
          },
        ]}
        trigger={
          <Button
            aria-label={label}
            className="px-2.5"
            disabled={disabled}
            iconLeft={icon}
            variant="ghost-hover"
          >
            <span className="hidden sm:inline">{label}</span>
          </Button>
        }
      />
      {creating && (
        <BankFormDialog
          onClose={() => setCreating(false)}
          onDone={onPick}
          open
        />
      )}
    </>
  );
}
