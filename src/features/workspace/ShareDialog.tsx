import { type ReactNode, useState } from 'react';
import type { Privacy, WorkspaceRole } from '@/api/types';
import { WarningBanner } from '@/components/banners/WarningBanner';
import { Button } from '@/components/ui/Button';
import { ContentSwap } from '@/components/ui/ContentSwap';
import { ConfirmDialog, SimpleDialog } from '@/components/ui/Dialog';
import type { IconName } from '@/components/ui/Icon';
import { Icon } from '@/components/ui/Icon';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/Select';
import { Separator } from '@/components/ui/Separator';
import { userToast } from '@/components/ui/userToast';
import { m } from '@/i18n';
import { track } from '@/lib/analytics';
import { cn } from '@/lib/cn';
import { deferStorageRefusal, describeError } from '@/lib/errors';
import { SettingRow } from '../../components/app/tabPanel';
import { Input } from '../../components/ui/Input';
import { MATERIALMODE_ICON } from '../materials/materialIconMappings';
import { WorkspaceMemberManager } from './WorkspaceMemberManager';

type SharedRole = Exclude<WorkspaceRole, 'owner'>;
type SavingField = 'privacy' | 'shareRole';
type PendingDangerousChange =
  | { kind: 'privacy'; value: Privacy }
  | { kind: 'shareRole'; value: SharedRole };

function privacyOptions(
  forWorkspace: boolean,
  hints: Partial<Record<Privacy, string>>
): {
  value: Privacy;
  label: string;
  icon: IconName;
  hint: string;
}[] {
  return [
    {
      hint:
        hints.private ??
        (forWorkspace ? m.share_invite_only_hint() : m.share_private_hint()),
      icon: 'lock',
      label: forWorkspace ? m.share_invite_only() : m.share_private(),
      value: 'private',
    },
    {
      hint: hints.link ?? m.share_link_hint(),
      icon: 'link',
      label: m.share_link(),
      value: 'link',
    },
    {
      hint: hints.public ?? m.share_public_hint(),
      icon: 'globe',
      label: m.share_public(),
      value: 'public',
    },
  ];
}

function sharedRoleOptions(): Array<{
  value: SharedRole;
  label: string;
  hint: string;
  icon: IconName;
}> {
  return [
    {
      hint: m.share_can_view_hint(),
      icon: MATERIALMODE_ICON['view'],
      label: m.share_can_view(),
      value: 'viewer',
    },
    {
      hint: m.share_can_edit_hint(),
      icon: MATERIALMODE_ICON['edit'],
      label: m.share_can_edit(),
      value: 'editor',
    },
  ];
}

function isPublicEditor(
  privacy: Privacy,
  shareRole: SharedRole | undefined
): boolean {
  return privacy === 'public' && shareRole === 'editor';
}

function toastShareSuccess() {
  userToast({
    title: m.share_updated(),
    variant: 'success',
  });
}

function toastShareError(err: unknown) {
  if (deferStorageRefusal(err)) return;
  const { description, title } = describeError(err);
  userToast({ description, title, variant: 'error' });
}

/** Generic share dialog: pick a visibility (private / link / public) and copy
 * the share link. Used by workspaces, quizzes, standalone flashcards and item
 * banks (their workspaces below). */
export function ShareDialog({
  open,
  onClose,
  title,
  privacy,
  onPrivacyChange,
  link,
  saving,
  workspaceId,
  shareRole,
  onShareRoleChange,
  canManageMembers = false,
  embedded = false,
  members = true,
  privacies,
  hints = {},
  extra,
}: {
  embedded?: boolean;
  /** The visibilities offered; every one without it. */
  privacies?: Privacy[];
  /** Hints in place of the generic ones (a bank's). */
  hints?: Partial<Record<Privacy, string>>;
  /** A section under a line at the dialog's foot (a bank's workspaces). */
  extra?: ReactNode;
  /** Off where the people are listed beside it (the Members page). */
  members?: boolean;
  open: boolean;
  onClose: () => void;
  title?: string;
  privacy: Privacy;
  /** Prefer returning a Promise (e.g. mutateAsync) so success/error toasts work. */
  onPrivacyChange: (privacy: Privacy) => void | Promise<unknown>;
  /** Absolute or app-relative URL viewers should open. */
  link: string;
  saving?: boolean;
  /** Enables link/public workspace permissions. */
  workspaceId?: string;
  /** Owner-only: mounts invitation and member management. */
  canManageMembers?: boolean;
  shareRole?: SharedRole;
  onShareRoleChange?: (role: SharedRole) => void | Promise<unknown>;
}) {
  const [copied, setCopied] = useState(false);
  const [savingField, setSavingField] = useState<SavingField | null>(null);
  const [pendingDangerous, setPendingDangerous] =
    useState<PendingDangerousChange | null>(null);
  const busy = Boolean(saving) || savingField !== null;
  const options = privacyOptions(!!workspaceId, hints).filter(
    (option) => !privacies || privacies.includes(option.value)
  );
  const roleOptions = sharedRoleOptions();
  const current = options.find((o) => o.value === privacy) ?? options[0];
  const currentRole =
    roleOptions.find((option) => option.value === shareRole) ?? roleOptions[0];
  const roleHint =
    privacy === 'public' && currentRole.value === 'editor'
      ? m.share_public_edit_anyone()
      : currentRole.hint;
  const absoluteLink = link.startsWith('http')
    ? link
    : `${window.location.origin}${link}`;
  const publicEditorActive = isPublicEditor(privacy, shareRole);

  async function copy() {
    try {
      await navigator.clipboard.writeText(absoluteLink);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      userToast({
        description: absoluteLink,
        title: m.share_copy_failed(),
        variant: 'warning',
      });
    }
  }

  async function applyPrivacyChange(next: Privacy) {
    setSavingField('privacy');
    try {
      await onPrivacyChange(next);
      if (next === 'link' || next === 'public') {
        track('share_link_created', { visibility: next });
      }
      toastShareSuccess();
    } catch (err) {
      toastShareError(err);
    } finally {
      setSavingField(null);
    }
  }

  async function applyShareRoleChange(next: SharedRole) {
    if (!onShareRoleChange) return;
    setSavingField('shareRole');
    try {
      await onShareRoleChange(next);
      toastShareSuccess();
    } catch (err) {
      toastShareError(err);
    } finally {
      setSavingField(null);
    }
  }

  function handlePrivacyChange(next: Privacy) {
    if (next === privacy || busy) return;
    if (isPublicEditor(next, shareRole)) {
      setPendingDangerous({ kind: 'privacy', value: next });
      return;
    }
    void applyPrivacyChange(next);
  }

  function handleShareRoleChange(next: SharedRole) {
    if (!onShareRoleChange || next === shareRole || busy) return;
    if (isPublicEditor(privacy, next)) {
      setPendingDangerous({ kind: 'shareRole', value: next });
      return;
    }
    void applyShareRoleChange(next);
  }

  function confirmDangerousChange() {
    if (!pendingDangerous) return;
    const pending = pendingDangerous;
    setPendingDangerous(null);
    if (pending.kind === 'privacy') void applyPrivacyChange(pending.value);
    else void applyShareRoleChange(pending.value);
  }

  const confirmingDangerous = pendingDangerous !== null;

  const content = (
    <>
      <div
        className={cn(
          'flex flex-col gap-6',
          embedded && 'flat:gap-4 flat:[&_[data-slot=setting-row]]:py-0'
        )}
      >
        <div className={cn('mt-3', embedded && 'flat:mt-0')}>
          <SettingRow hint={current.hint} title={m.share_visibility()}>
            <div className="w-40 shrink-0 sm:w-auto sm:min-w-45 sm:max-w-70">
              <Select
                disabled={busy}
                onValueChange={(v) => handlePrivacyChange(v as Privacy)}
                value={privacy}
              >
                <SelectTrigger
                  aria-label={m.share_visibility()}
                  data-privacy={privacy}
                  loading={savingField === 'privacy'}
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectGroup>
                    {options.map((o) => (
                      <SelectItem
                        className={
                          o.value === 'public' && shareRole === 'editor'
                            ? 'text-tint-error-fg hover:bg-tint-error'
                            : undefined
                        }
                        iconAndValue={o}
                        key={o.value}
                        value={o.value}
                      />
                    ))}
                  </SelectGroup>
                </SelectContent>
              </Select>
            </div>
          </SettingRow>
        </div>
        {workspaceId &&
          privacy !== 'private' &&
          shareRole &&
          onShareRoleChange && (
            <SettingRow hint={roleHint} title={m.share_anyone_with_access()}>
              <div className="w-40 shrink-0 sm:w-auto sm:min-w-45 sm:max-w-70">
                <Select
                  disabled={busy}
                  onValueChange={(value) =>
                    handleShareRoleChange(value as SharedRole)
                  }
                  value={shareRole}
                >
                  <SelectTrigger
                    aria-label={m.share_anyone_with_access()}
                    data-share-role={shareRole}
                    loading={savingField === 'shareRole'}
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      {roleOptions.map((option) => (
                        <SelectItem
                          className={
                            option.value === 'editor' && privacy === 'public'
                              ? 'text-tint-error-fg hover:bg-tint-error'
                              : undefined
                          }
                          iconAndValue={option}
                          key={option.value}
                          value={option.value}
                        />
                      ))}
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </div>
            </SettingRow>
          )}
        {publicEditorActive && (
          <WarningBanner message={m.share_public_edit_warning()} />
        )}
        {privacy !== 'private' && (
          <div className="flex items-center gap-2 sm:gap-3.5">
            <Input
              disabled
              type="text"
              value={absoluteLink}
              wrapperClassName="has-disabled:pointer-events-auto has-disabled:cursor-auto min-w-0 flex-1"
            />
            {/* Copy and Open in a new tab, touching. */}
            <div className="flex">
              <Button
                aria-label={copied ? m.action_copied() : m.action_copy()}
                className="aspect-square px-0"
                onClick={copy}
                variant="ghost-hover"
              >
                <ContentSwap contentKey={String(copied)} kind="icon">
                  <Icon name={copied ? 'check' : 'copy'} />
                </ContentSwap>
              </Button>
              {workspaceId && (
                <Button
                  asChild
                  className="aspect-square px-0"
                  variant="ghost-hover"
                >
                  <a
                    aria-label={m.summary_preview()}
                    href={absoluteLink}
                    rel="noopener noreferrer"
                    target="_blank"
                  >
                    <Icon name="externalLink" />
                  </a>
                </Button>
              )}
            </div>
          </div>
        )}
        {workspaceId && members && (
          <>
            <Separator />
            <WorkspaceMemberManager
              canManage={canManageMembers}
              workspaceId={workspaceId}
            />
          </>
        )}
        {extra && (
          <>
            <Separator />
            {extra}
          </>
        )}
      </div>
      <ConfirmDialog
        body={m.share_public_edit_warning()}
        confirmLabel={m.action_confirm()}
        danger
        onClose={() => setPendingDangerous(null)}
        onConfirm={confirmDangerousChange}
        open={confirmingDangerous}
        title={m.share_public_edit_title()}
      />
    </>
  );
  if (embedded) return content;
  return (
    <SimpleDialog
      onClose={() => {
        if (confirmingDangerous) return;
        onClose();
      }}
      onEscapeKeyDown={(e) => {
        if (confirmingDangerous) e.preventDefault();
      }}
      onInteractOutside={(e) => {
        if (confirmingDangerous) e.preventDefault();
      }}
      onPointerDownOutside={(e) => {
        if (confirmingDangerous) e.preventDefault();
      }}
      open={open}
      title={title ?? m.action_share()}
    >
      {content}
    </SimpleDialog>
  );
}
