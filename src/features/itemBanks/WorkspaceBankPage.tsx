import { useNavigate } from '@tanstack/react-router';
import { useState } from 'react';
import { useWorkspaceItemBanks } from '@/api/itemBanks';
import { ErrorState } from '@/components/app/ErrorState';
import { ListToolbar, toggleValue } from '@/components/app/ListToolbar';
import { Button } from '@/components/ui/Button';
import { SkeletonList } from '@/components/ui/feedback';
import { PracticeFrame, StudyTabs } from '@/features/study/practice/studyPage';
import { m } from '@/i18n';
import { unexpectedErrorId } from '@/lib/errors';
import { BankFormDialog } from './BankFormDialog';
import {
  BANK_ASCENDING_FIRST,
  type BankSort,
  BankTable,
  sortBanks,
} from './BankRows';

type Owner = 'mine' | 'shared';

/**
 * A class's Question bank, a tab of its staff's Study (Epo 2026-12-03, board
 * ClassBanks): the banks shared with the class, in the Question banks list,
 * with what the class may do with each. New bank makes one of the caller's
 * that the class can edit.
 */
export function WorkspaceBankPage({ workspaceId }: { workspaceId: string }) {
  const navigate = useNavigate();
  const { data, error, isError, isPending, refetch } =
    useWorkspaceItemBanks(workspaceId);
  const [owners, setOwners] = useState<Owner[]>([]);
  const [order, setOrder] = useState<{ ascending: boolean; sort: BankSort }>({
    ascending: true,
    sort: 'name',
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
    <PracticeFrame>
      <h1 className="t-page-title">{m.workspace_tab_study()}</h1>
      <StudyTabs staff value="bank" workspaceId={workspaceId} />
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
        className="mt-2 -mb-1"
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
        inPage
        onResetFilters={() => setOwners([])}
      />
      {isPending ? (
        <SkeletonList className="mt-4" count={3} rowHeight={36} />
      ) : isError ? (
        <ErrorState
          className="h-auto py-20"
          errorId={unexpectedErrorId(error)}
          onRetry={() => void refetch()}
          title={m.bank_load_failed()}
          variant="panel"
        />
      ) : (
        <div className="mt-2 flex flex-col gap-4">
          {banks.length > 0 && (
            <BankTable
              banks={banks}
              classCan
              sorting={{
                ...order,
                ascendingFirst: BANK_ASCENDING_FIRST,
                onSortChange: (sort, ascending) =>
                  setOrder({ ascending, sort }),
              }}
            />
          )}
          <p className="t-meta text-fg-muted">{m.bank_class_new_hint()}</p>
        </div>
      )}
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
          workspaceId={workspaceId}
        />
      )}
    </PracticeFrame>
  );
}
