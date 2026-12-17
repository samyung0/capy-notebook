import { useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useRef, useState } from 'react';
import { create } from 'zustand';
import { qk } from '@/api/client';
import { meQuery, useMe } from '@/api/hooks';
import { showErrorToast } from '@/api/queryClient';
import {
  AccountState,
  type AccountStatus,
  StorageUsageLevel,
  type Workspace,
} from '@/api/types';
import { Button } from '@/components/ui/Button';
import { SimpleDialog, useIsPhone } from '@/components/ui/Dialog';
import { Icon } from '@/components/ui/Icon';
import { ToolbarButton } from '@/components/ui/ToolbarButton';
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@/components/ui/Tooltip';
import { userToast } from '@/components/ui/userToast';
import { m } from '@/i18n';
import { settingsLink } from '@/lib/accountSettings';
import { cn } from '@/lib/cn';
import { handleWorkspaceRefusals } from '@/lib/errors';
import { useOnlineStatus } from '@/lib/online';

type StorageStatus = {
  kind: 'frozen-self' | 'full' | 'near';
  title: string;
  short: string;
  body: string;
};

/**
 * The viewer's own storage status inside a workspace, most severe first:
 * frozen, full (grace counts as full), then near the limit. What the viewer
 * adds is charged to them (uploader pays), so their own account is what can
 * refuse it; another payer's full storage shows on its items as the read-only
 * strip instead.
 */
export function useStorageStatus(): StorageStatus | null {
  const { data: me } = useMe({ errorBoundary: false });
  return storageStatus(me?.account);
}

export function storageStatus(
  account: Pick<AccountStatus, 'state' | 'storageUsage'> | undefined
): StorageStatus | null {
  if (!account) return null;
  if (account.state === AccountState.over_quota_frozen)
    return {
      body: m.account_banner_frozen_body(),
      kind: 'frozen-self',
      short: m.account_frozen_short(),
      title: m.account_banner_frozen_title(),
    };
  if (
    account.state === AccountState.over_quota_grace ||
    account.storageUsage === StorageUsageLevel.full
  )
    return {
      body: m.workspace_storage_owner_self_body(),
      kind: 'full',
      short: m.workspace_storage_owner_self_short(),
      title: m.workspace_storage_owner_self_title(),
    };
  if (account.storageUsage === StorageUsageLevel.near_limit)
    return {
      body: m.workspace_storage_near_self_body(),
      kind: 'near',
      short: m.workspace_storage_near_self_short(),
      title: m.workspace_storage_near_self_title(),
    };
  return null;
}

/** The storage details dialog, opened from the entry toast or the header. */
export const useStorageDialog = create<{
  open: boolean;
  setOpen: (open: boolean) => void;
}>((set) => ({ open: false, setOpen: (open) => set({ open }) }));

/** Writes refused for the viewer's own storage: each one re-shows the
 * workspace's storage toast with a full timer (WorkspaceHealth). */
const useStorageRefusals = create<{ count: number; refused: () => void }>(
  (set) => ({
    count: 0,
    refused: () => set((state) => ({ count: state.count + 1 })),
  })
);

/**
 * Making an Assignment or a graded quiz, or publishing a draft, is refused
 * while the viewer's storage is full or frozen (Epo 2026-12-01): the returned
 * check shows the storage toast an upload refused past the limit shows and
 * answers true then, so the caller opens no form and sends nothing.
 */
export function useStorageBlock(): () => boolean {
  const status = useStorageStatus();
  const refused = useStorageRefusals((state) => state.refused);
  return () => {
    if (!status || status.kind === 'near') return false;
    refused();
    return true;
  };
}

/** The file status slot's offline icon; renders nothing while online. */
export function OfflineStatus() {
  const online = useOnlineStatus();
  if (online) return null;
  return (
    <Tooltip>
      <TooltipTrigger
        className="inline-flex size-(--toolbar-button) shrink-0 items-center justify-center rounded-button outline-none focus-visible:ring-2 focus-visible:ring-action"
        data-connection-status="offline"
        render={<span role="status" />}
        tabIndex={0}
      >
        <Icon className="size-4 lg:size-5" name="wifiOff" />
        <span className="sr-only">{m.connection_offline_title()}</span>
      </TooltipTrigger>
      <TooltipContent side="bottom">
        {m.connection_offline_title()}
      </TooltipContent>
    </Tooltip>
  );
}

/** The viewer's own account is frozen (read-only): global create controls
 * outside workspaces are disabled, read from /me. */
export function useAccountFrozen(): boolean {
  const { data: me } = useMe({ errorBoundary: false });
  return me?.account?.state === AccountState.over_quota_frozen;
}

function StatusTriangle({
  onClick,
  status,
}: {
  onClick: () => void;
  status: StorageStatus;
}) {
  const near = status.kind === 'near';
  return (
    <ToolbarButton
      className={cn(
        'lg:[&_svg]:size-5',
        near
          ? 'text-tint-warning-fg hover:bg-tint-warning/85 hover:text-tint-warning-fg'
          : 'text-tint-error-fg hover:bg-tint-error/85 hover:text-tint-error-fg'
      )}
      data-storage-status={status.kind}
      label={status.title}
      onClick={onClick}
    >
      <Icon name="error" />
    </ToolbarButton>
  );
}

/**
 * The workspace status triangle: amber near the limit, red when full or
 * frozen. It opens the details dialog; its tooltip is the status title.
 */
export function WorkspaceStatusButton() {
  const status = useStorageStatus();
  const openDialog = useStorageDialog((state) => state.setOpen);
  if (!status) return null;
  return <StatusTriangle onClick={() => openDialog(true)} status={status} />;
}

/**
 * The same red triangle in the header of a page whose create controls a frozen
 * account disables; it hosts its own details dialog.
 */
export function AccountStatusButton() {
  const frozen = useAccountFrozen();
  const [open, setOpen] = useState(false);
  if (!frozen) return null;
  const status = storageStatus({
    state: AccountState.over_quota_frozen,
    storageUsage: StorageUsageLevel.full,
  }) as StorageStatus;
  return (
    <>
      <StatusTriangle onClick={() => setOpen(true)} status={status} />
      <StorageDialog
        onClose={() => setOpen(false)}
        open={open}
        status={status}
      />
    </>
  );
}

function StorageDialog({
  onClose,
  open,
  status,
}: {
  onClose: () => void;
  open: boolean;
  status: StorageStatus;
}) {
  const phone = useIsPhone();
  const subscription = (
    <Button asChild rounded="large" size="md">
      <Link search={{ tab: 'subscription' }} to="/billing">
        {m.account_banner_subscription()}
      </Link>
    </Button>
  );
  return (
    <SimpleDialog
      action={phone && subscription}
      footer={
        <>
          <Button asChild rounded="large" size="md" variant="ghost-hover">
            <Link {...settingsLink()}>{m.account_banner_settings()}</Link>
          </Button>
          {!phone && subscription}
        </>
      }
      onClose={onClose}
      open={open}
      title={status.title}
      width={440}
    >
      <p className="text-fg-secondary">{status.body}</p>
    </SimpleDialog>
  );
}

/**
 * A write refused inside a workspace: `refresh` re-reads the workspace and
 * account, then the refreshed status shows (`showStatus`). Refusals arriving
 * while a refresh runs share it. When the refresh fails (react-query keeps the
 * stale data) or shows no status that refuses writes, the error's own toast
 * shows instead (`showError`, the offline one when offline).
 */
export function refusalHandler(
  refresh: () => Promise<StorageStatus | null>,
  showStatus: () => void,
  showError: (error: unknown) => void
) {
  let running = false;
  return (error: unknown) => {
    if (running) return;
    running = true;
    void refresh()
      .then(
        (status) => {
          if (!status || status.kind === 'near') showError(error);
          else showStatus();
        },
        () => showError(error)
      )
      .finally(() => {
        running = false;
      });
  };
}

/** The offline toast. Its id is the back-online toast's too, so either
 * replaces the other instead of stacking (and a second one, as Add file's
 * picker shows, replaces the first). */
export function toastOffline() {
  userToast({
    description: m.connection_offline_body(),
    id: 'workspace-offline',
    title: m.connection_offline_title(),
    variant: 'warning',
  });
}

/**
 * Toasts going offline (and arriving offline), coming back online, and the
 * storage status once per workspace visit, and hosts the storage details dialog. A write refused for a
 * frozen account or a storage limit refreshes the account, then shows the
 * status again as a fresh toast instead of a generic one (see refusalHandler).
 */
export function WorkspaceHealth({ workspace }: { workspace: Workspace }) {
  const status = useStorageStatus();
  const online = useOnlineStatus();
  const { open, setOpen } = useStorageDialog();
  const shown = useRef({ id: '', kinds: new Set<string>(), refusals: 0 });
  const qc = useQueryClient();
  const { count: refusals, refused } = useStorageRefusals();

  useEffect(
    () =>
      handleWorkspaceRefusals(
        refusalHandler(
          async () => {
            const refresh = { throwOnError: true };
            await Promise.all([
              qc.invalidateQueries(
                { queryKey: qk.workspace(workspace.id) },
                refresh
              ),
              qc.invalidateQueries({ queryKey: qk.me }, refresh),
            ]);
            return storageStatus(qc.getQueryData(meQuery().queryKey)?.account);
          },
          refused,
          showErrorToast
        )
      ),
    [qc, workspace.id, refused]
  );

  // Back online replaces a visible offline toast (toastOffline).
  const wasOffline = useRef(false);
  useEffect(() => {
    if (online) {
      if (!wasOffline.current) return;
      wasOffline.current = false;
      userToast({
        description: m.connection_online_body(),
        id: 'workspace-offline',
        title: m.connection_online_title(),
        variant: 'success',
      });
      return;
    }
    wasOffline.current = true;
    toastOffline();
  }, [online, workspace.id]);

  useEffect(() => {
    // A new workspace or a refusal shows the status afresh.
    if (
      shown.current.id !== workspace.id ||
      shown.current.refusals !== refusals
    )
      shown.current = { id: workspace.id, kinds: new Set(), refusals };
    if (!status || shown.current.kinds.has(status.kind)) return;
    shown.current.kinds.add(status.kind);
    userToast({
      button: { label: m.action_details(), onClick: () => setOpen(true) },
      description: status.short,
      // A refusal or a new kind re-shows the status as a new toast with its
      // full timer.
      id: `workspace-storage-${workspace.id}:${status.kind}:${refusals}`,
      title: status.title,
      variant: status.kind === 'near' ? 'warning' : 'error',
    });
  }, [workspace.id, status, setOpen, refusals]);

  useEffect(() => () => setOpen(false), [setOpen]);

  if (!status) return null;
  return (
    <StorageDialog onClose={() => setOpen(false)} open={open} status={status} />
  );
}
