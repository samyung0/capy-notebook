import { useState } from 'react';
import { useWorkspaces } from '@/api/hooks';
import {
  useShareItemBank,
  useUnshareItemBank,
  useUpdateItemBank,
} from '@/api/itemBanks';
import type { ItemBank, ItemBankPrivacy, ItemBankShareRole } from '@/api/types';
import { WorkspaceCell } from '@/components/app/WorkspaceCell';
import { Button } from '@/components/ui/Button';
import { Icon } from '@/components/ui/Icon';
import { InputTitle } from '@/components/ui/Input';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/Select';
import { TwoWaySwitch } from '@/components/ui/TwoWaySwitch';
import { ShareDialog } from '@/features/workspace/ShareDialog';
import { RoleSelect } from '@/features/workspace/WorkspaceMemberManager';
import { m } from '@/i18n';
import { features } from '@/lib/features';
import { bankName } from './bankText';

const roles = () =>
  [
    { label: m.share_can_view(), value: 'viewer' },
    { label: m.share_can_edit(), value: 'editor' },
  ] as const;

/**
 * A bank's Share (Epo 2026-12-03, boards Share and ShareLink): the app's
 * share dialog with Private ("Only you and the selected workspaces."),
 * Shared link and Public (listed on Explore, so offered only while Explore is
 * on or the bank is public already), each hint worded for a bank, then the
 * workspaces whose owner and editors may use it, Can view or Can edit,
 * never their students and viewers.
 */
export function BankShareDialog({
  bank,
  onClose,
  open,
}: {
  bank: ItemBank;
  onClose: () => void;
  open: boolean;
}) {
  const { mutateAsync: update } = useUpdateItemBank();
  return (
    <ShareDialog
      extra={<BankWorkspaces bank={bank} />}
      hints={{
        link: m.bank_link_hint(),
        private: m.bank_private_hint(),
        public: m.bank_public_hint(),
      }}
      link={bank.sharePath ?? ''}
      onClose={onClose}
      onPrivacyChange={(privacy) =>
        update({ id: bank.id, privacy: privacy as ItemBankPrivacy })
      }
      open={open}
      privacies={
        features.explore || bank.privacy === 'public'
          ? undefined
          : ['private', 'link']
      }
      privacy={bank.privacy}
      title={m.bank_share_title({ name: bankName(bank) })}
    />
  );
}

/** The workspaces section, shaped as the members list: what a new share may
 * do, the workspace to add, then each share with its role and a remove. */
function BankWorkspaces({ bank }: { bank: ItemBank }) {
  const { data: workspaces = [] } = useWorkspaces(
    { sort: 'accessed' },
    { errorBoundary: false }
  );
  const { isPending: sharing, mutate: share } = useShareItemBank();
  const { isPending: unsharing, mutate: unshare } = useUnshareItemBank();
  const [role, setRole] = useState<ItemBankShareRole>('viewer');
  const [picked, setPicked] = useState('');
  // Workspaces the caller owns or edits, not shared with yet.
  const shared = new Set(bank.shares.map((row) => row.workspaceId));
  const addable = workspaces.filter(
    (ws) => (ws.isOwner || ws.role === 'editor') && !shared.has(ws.id)
  );
  const busy = sharing || unsharing;
  return (
    <section aria-labelledby="bank-workspaces-title">
      <InputTitle id="bank-workspaces-title">{m.bank_workspaces()}</InputTitle>
      <p className="t-meta text-fg-muted">{m.bank_workspaces_hint()}</p>
      <div className="mt-3 flex flex-col gap-2">
        <TwoWaySwitch
          className="self-start"
          disabled={busy}
          label={m.bank_workspaces()}
          onChange={setRole}
          options={roles()}
          value={role}
        />
        <div className="flex gap-2">
          <div className="min-w-0 flex-1">
            <Select disabled={busy} onValueChange={setPicked} value={picked}>
              <SelectTrigger aria-label={m.bank_pick_workspace()}>
                <SelectValue placeholder={m.bank_pick_workspace()} />
              </SelectTrigger>
              <SelectContent>
                <SelectGroup>
                  {addable.map((ws) => (
                    <SelectItem key={ws.id} value={ws.id}>
                      {ws.name}
                    </SelectItem>
                  ))}
                </SelectGroup>
              </SelectContent>
            </Select>
          </div>
          <Button
            disabled={busy || !picked}
            iconRight="plus"
            onClick={() =>
              share(
                { bankId: bank.id, role, workspaceId: picked },
                { onSuccess: () => setPicked('') }
              )
            }
            variant="ghost-hover"
          >
            {m.bank_share_add()}
          </Button>
        </div>
      </div>
      <div className="mt-4 flex flex-col gap-1.5">
        {bank.shares.map((row) => (
          <div className="flex items-center gap-2 py-1" key={row.workspaceId}>
            <WorkspaceCell
              className="min-w-0 flex-1 font-medium text-sm"
              iconId={row.iconId}
              iconImageUrl={row.iconImageUrl}
              name={row.name}
            />
            <RoleSelect
              className="w-32"
              disabled={busy}
              label={m.bank_share_role_of({ name: row.name })}
              onChange={(next) =>
                share({
                  bankId: bank.id,
                  role: next,
                  workspaceId: row.workspaceId,
                })
              }
              options={roles()}
              value={row.role}
            />
            <Button
              aria-label={m.bank_unshare({ name: row.name })}
              className="aspect-square px-0"
              disabled={busy}
              onClick={() =>
                unshare({ bankId: bank.id, workspaceId: row.workspaceId })
              }
              variant="danger-light"
            >
              <Icon name="trash" />
            </Button>
          </div>
        ))}
      </div>
    </section>
  );
}
