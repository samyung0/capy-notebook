import { useNavigate } from '@tanstack/react-router';
import { type ReactNode, useState } from 'react';
import { useDeleteItemBank, useDuplicateItemBank } from '@/api/itemBanks';
import type { ItemBank } from '@/api/types';
import { ItemCard, ItemList } from '@/components/app/ItemCard';
import type { ColumnSort } from '@/components/app/SortHeader';
import { Avatar } from '@/components/ui/Avatar';
import { ConfirmDialog } from '@/components/ui/Dialog';
import { Icon } from '@/components/ui/Icon';
import { Menu, type MenuItem } from '@/components/ui/Menu';
import { BankCoverDialog } from '@/features/explore/ItemCoverDialog';
import { relativeTime } from '@/features/materials/MaterialListCard';
import { m } from '@/i18n';
import { BankFormDialog } from './BankFormDialog';
import { BankShareDialog } from './BankShareDialog';
import { bankName, bankNote, questionCount } from './bankText';

export type BankSort = 'name' | 'owner' | 'questions' | 'updated';

/** Text columns sort A to Z first; counts and dates largest first. */
export const BANK_ASCENDING_FIRST = ['name', 'owner'] as const;

/** The owner as the list shows them: You for the caller's own. */
const ownerName = (bank: ItemBank) =>
  bank.role === 'owner' ? m.bank_you() : bank.owner.name;

/** The banks in the list's order; the server sends all of them, so the list
 * sorts here. */
export function sortBanks(
  banks: ItemBank[],
  { ascending, sort }: Pick<ColumnSort<BankSort>, 'ascending' | 'sort'>
) {
  const value = (bank: ItemBank): string | number =>
    sort === 'name'
      ? bankName(bank)
      : sort === 'owner'
        ? ownerName(bank)
        : sort === 'questions'
          ? bank.count
          : bank.updatedAt;
  return [...banks].sort((a, b) => {
    const x = value(a);
    const y = value(b);
    const order =
      typeof x === 'number' && typeof y === 'number'
        ? x - y
        : String(x).localeCompare(String(y));
    return ascending ? order : -order;
  });
}

/** A bank's ⋮ (Epo 2026-12-03, board Banks): Change cover (Epo 2026-12-05,
 * board PickOpen), Edit details and Share for its owner, Duplicate for
 * everyone, Delete for its owner but never My bank. The bank's page passes
 * its header's `trigger` and leaves out Share, which sits beside it. */
export function BankMenu({
  bank,
  onDeleted,
  onDuplicated,
  share = true,
  trigger,
}: {
  bank: ItemBank;
  onDeleted?: () => void;
  onDuplicated?: (copy: ItemBank) => void;
  share?: boolean;
  trigger?: ReactNode;
}) {
  const [open, setOpen] = useState<
    'cover' | 'edit' | 'share' | 'delete' | null
  >(null);
  const { isPending: duplicating, mutate: duplicate } = useDuplicateItemBank();
  const { isPending: deleting, mutate: remove } = useDeleteItemBank();
  const owner = bank.role === 'owner';
  const items: MenuItem[] = [
    ...(owner
      ? [
          {
            icon: 'image' as const,
            label: m.cover_change(),
            onClick: () => setOpen('cover'),
          },
          {
            icon: 'pencil' as const,
            label: m.bank_edit_details(),
            onClick: () => setOpen('edit'),
          },
          ...(share
            ? [
                {
                  icon: 'link' as const,
                  label: m.action_share(),
                  onClick: () => setOpen('share'),
                },
              ]
            : []),
        ]
      : []),
    {
      disabled: duplicating,
      icon: 'copy',
      label: m.bank_duplicate(),
      onClick: () =>
        duplicate(bank.id, { onSuccess: (copy) => onDuplicated?.(copy) }),
    },
    ...(owner && !bank.isDefault
      ? [
          {
            danger: true,
            icon: 'trash' as const,
            label: m.action_delete(),
            onClick: () => setOpen('delete'),
            separated: true,
          },
        ]
      : []),
  ];
  return (
    <>
      <Menu align="end" items={items} trigger={trigger} />
      {open === 'cover' && (
        <BankCoverDialog bank={bank} onClose={() => setOpen(null)} />
      )}
      {open === 'edit' && (
        <BankFormDialog bank={bank} onClose={() => setOpen(null)} open />
      )}
      {open === 'share' && (
        <BankShareDialog bank={bank} onClose={() => setOpen(null)} open />
      )}
      <ConfirmDialog
        body={m.bank_delete_bank_body({ questions: questionCount(bank.count) })}
        confirmLabel={m.action_delete()}
        danger
        isSubmitting={deleting}
        onClose={() => setOpen(null)}
        onConfirm={() =>
          remove(bank.id, {
            onSuccess: () => {
              setOpen(null);
              onDeleted?.();
            },
          })
        }
        open={open === 'delete'}
        title={m.bank_delete_title({ name: bankName(bank) })}
      />
    </>
  );
}

/** The owner column: their picture, or initials, and name. */
function BankOwner({ bank }: { bank: ItemBank }) {
  return (
    <div className="flex min-w-0 items-center gap-2">
      <Avatar
        aria-hidden
        className="size-5 text-[10px] max-md:size-4 max-md:text-[8px]"
        name={bank.owner.name}
        src={bank.owner.avatarUrl}
      />
      <span className="truncate">{ownerName(bank)}</span>
    </div>
  );
}

/**
 * Banks in Files' list (Epo 2026-12-03, boards Banks and ClassBanks): name,
 * owner, questions, then when it changed, or with `classCan` what the class
 * may do with it. Each row opens its bank; its ⋮ is the bank's menu.
 */
export function BankTable({
  banks,
  classCan = false,
  sorting,
}: {
  banks: ItemBank[];
  /** The class tab's last column, in place of Updated. */
  classCan?: boolean;
  sorting: ColumnSort<BankSort>;
}) {
  const navigate = useNavigate();
  return (
    <ItemList
      columns={[
        { label: m.list_col_name(), sort: 'name' },
        { label: m.common_owner(), sort: 'owner' },
        { label: m.bank_col_questions(), sort: 'questions' },
        classCan
          ? m.bank_col_class_can()
          : { label: m.bank_col_updated(), sort: 'updated' },
      ]}
      sorting={sorting}
      view="list"
    >
      {banks.map((bank) => (
        <ItemCard
          actions={
            <BankMenu
              bank={bank}
              onDuplicated={(copy) =>
                void navigate({
                  params: { bankId: copy.id },
                  to: '/question-banks/$bankId',
                })
              }
            />
          }
          // Phones read the count on the second line, so it names itself.
          details={
            <>
              <span className="md:hidden">{questionCount(bank.count)}</span>
              <span className="max-md:hidden">{bank.count}</span>
            </>
          }
          icon={
            <Icon
              className="size-4 shrink-0 -translate-y-px text-fg-muted"
              name="archive"
            />
          }
          key={bank.id}
          link={{ params: { bankId: bank.id }, to: '/question-banks/$bankId' }}
          meta={
            classCan
              ? bank.workspaceRole === 'editor'
                ? m.members_role_edit()
                : m.members_role_view()
              : relativeTime(bank.updatedAt)
          }
          place={<BankOwner bank={bank} />}
          title={bankName(bank)}
          titleNote={classCan ? undefined : bankNote(bank)}
          view="list"
        />
      ))}
    </ItemList>
  );
}
