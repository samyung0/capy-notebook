import { useNavigate } from '@tanstack/react-router';
import { useState } from 'react';
import { useItemBanks } from '@/api/itemBanks';
import { ErrorState } from '@/components/app/ErrorState';
import { ListToolbar, toggleValue } from '@/components/app/ListToolbar';
import { PageBody, PageHeader, PagePanel } from '@/components/app/layout';
import { Button } from '@/components/ui/Button';
import { SkeletonList } from '@/components/ui/feedback';
import { BankFormDialog } from '@/features/itemBanks/BankFormDialog';
import {
  BANK_ASCENDING_FIRST,
  type BankSort,
  BankTable,
  sortBanks,
} from '@/features/itemBanks/BankRows';
import { m } from '@/i18n';
import { unexpectedErrorId } from '@/lib/errors';

type Owner = 'mine' | 'shared';

/**
 * Question banks (Epo 2026-12-03, board Banks): every bank the caller reaches,
 * theirs and those shared with them, in Files' list. Filter by owner; the
 * header sorts; New bank makes one.
 */
export default function ItemBanks() {
  const navigate = useNavigate();
  const { data, error, isError, isPending, refetch } = useItemBanks();
  const [owners, setOwners] = useState<Owner[]>([]);
  const [order, setOrder] = useState<{ ascending: boolean; sort: BankSort }>({
    ascending: false,
    sort: 'updated',
  });
  const [creating, setCreating] = useState(false);
  const banks = sortBanks(
    (data ?? []).filter(
      (bank) =>
        owners.length === 0 ||
        owners.includes(bank.role === 'owner' ? 'mine' : 'shared')
    ),
    order
  );

  return (
    <PagePanel
      header={
        <PageHeader
          className="justify-between"
          title={m.nav_question_banks()}
        />
      }
    >
      <ListToolbar
        action={
          <Button
            className="px-2.5 font-bold text-link"
            iconLeft="plus"
            onClick={() => setCreating(true)}
            variant="ghost-hover"
          >
            {m.bank_new()}
          </Button>
        }
        filters={[
          {
            key: 'owner',
            label: m.files_filter_owner(),
            onToggle: (value) => setOwners(toggleValue(owners, value as Owner)),
            options: [
              { label: m.bank_owner_mine(), value: 'mine' },
              { label: m.bank_shared_with_me(), value: 'shared' },
            ],
            selected: owners,
          },
        ]}
        onResetFilters={() => setOwners([])}
      />
      <PageBody belowToolbar>
        {isPending ? (
          <SkeletonList className="mt-2" count={4} rowHeight={36} />
        ) : isError ? (
          <ErrorState
            className="h-auto py-20"
            errorId={unexpectedErrorId(error)}
            onRetry={() => void refetch()}
            title={m.bank_load_failed()}
            variant="panel"
          />
        ) : banks.length === 0 ? (
          <p className="py-10 text-center text-fg-muted">
            {m.common_no_matches()}
          </p>
        ) : (
          <BankTable
            banks={banks}
            sorting={{
              ...order,
              ascendingFirst: BANK_ASCENDING_FIRST,
              onSortChange: (sort, ascending) => setOrder({ ascending, sort }),
            }}
          />
        )}
      </PageBody>
      {creating && (
        <BankFormDialog
          onClose={() => setCreating(false)}
          onDone={(bank) =>
            void navigate({
              params: { bankId: bank.id },
              to: '/question-banks/$bankId',
            })
          }
          open
        />
      )}
    </PagePanel>
  );
}
