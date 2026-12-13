import { useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import { qk } from '@/api/client';
import {
  useDeleteWorkspace,
  useForgetWorkspace,
  useUpdateWorkspaceSharing,
} from '@/api/hooks';
import type { CoverConfig, Workspace } from '@/api/types';
import { CollectionCardFace } from '@/components/app/CollectionCardFace';
import { ConfirmDialog } from '@/components/ui/Dialog';
import { Menu } from '@/components/ui/Menu';
import {
  canManageWorkspaceSettings,
  hasWorkspaceSettings,
} from '@/features/workspace/access';
import { CloneWorkspaceDialog } from '@/features/workspace/CloneWorkspaceDialog';
import { ShareDialog } from '@/features/workspace/ShareDialog';
import { WorkspaceSettingsDialog } from '@/features/workspace/WorkspaceSettingsDialog';
import { m } from '@/i18n';
import { CardActions } from './CardActions';
import { Skeleton } from './feedback';

export function WorkspaceCard({ workspace }: { workspace: Workspace }) {
  const qc = useQueryClient();
  const { mutate: deleteWorkspace } = useDeleteWorkspace();
  const { mutate: forget } = useForgetWorkspace();
  const { isPending: updateSharingIsPending, mutateAsync: updateSharing } =
    useUpdateWorkspaceSharing();
  const [shareOpen, setShareOpen] = useState(false);
  const [editOpen, setEditOpen] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [cloneOpen, setCloneOpen] = useState(false);
  const canManage = workspace.capabilities.canManageMembers;
  const canSettings = canManageWorkspaceSettings(workspace);
  const menuItems = [
    // Members and anyone who may clone have settings; managers also share.
    ...(hasWorkspaceSettings(workspace)
      ? [
          {
            icon: 'settings' as const,
            label: m.workspace_settings(),
            onClick: () => setEditOpen(true),
          },
        ]
      : []),
    ...(canSettings
      ? [
          {
            icon: 'link' as const,
            label: m.action_share(),
            onClick: () => setShareOpen(true),
          },
        ]
      : []),
    ...(workspace.canClone
      ? [
          {
            icon: 'clone' as const,
            label: m.action_clone_workspace(),
            onClick: () => setCloneOpen(true),
          },
        ]
      : []),
    // A workspace held only as a visitor (no membership) can be forgotten.
    ...(workspace.role
      ? []
      : [
          {
            icon: 'forget' as const,
            label: m.action_forget(),
            onClick: () => forget(workspace.id),
          },
        ]),
    ...(canManage
      ? [
          {
            danger: true,
            icon: 'trash' as const,
            label: m.action_delete(),
            onClick: () => setConfirmDelete(true),
          },
        ]
      : []),
  ];
  return (
    <div className="group/card relative rounded-card transition-[translate,box-shadow] duration-200 hover:-translate-y-0.5 hover:shadow-card">
      <Link
        className="block rounded-card focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-action"
        key={workspace.id}
        params={{ workspaceId: workspace.id }}
        preload="intent"
        to="/workspaces/$workspaceId"
      >
        <WorkspaceCardFace
          cover={workspace.cover}
          ownerId={workspace.id}
          workspace={workspace}
        />
      </Link>
      <CardActions className="top-2 right-2">
        <Menu align="start" items={menuItems} />
      </CardActions>
      {editOpen && (
        <WorkspaceSettingsDialog
          onClose={() => setEditOpen(false)}
          open
          workspace={workspace}
        />
      )}
      {cloneOpen && (
        <CloneWorkspaceDialog
          open
          setOpen={setCloneOpen}
          workspace={workspace}
        />
      )}
      {canSettings && (
        <>
          <ShareDialog
            canManageMembers={canManage}
            link={workspace.sharePath}
            onClose={() => setShareOpen(false)}
            onPrivacyChange={(privacy) =>
              updateSharing({ id: workspace.id, privacy })
            }
            onShareRoleChange={(shareRole) =>
              updateSharing({ id: workspace.id, shareRole })
            }
            open={shareOpen}
            privacy={workspace.privacy}
            saving={updateSharingIsPending}
            shareRole={workspace.shareRole}
            title={m.workspace_share_title()}
            workspaceId={workspace.id}
          />
          <ConfirmDialog
            body={m.workspace_delete_confirm_body()}
            confirmLabel={m.trash_delete_forever()}
            onClose={() => setConfirmDelete(false)}
            onConfirm={() =>
              deleteWorkspace(workspace.id, {
                // Back to its page then fetches it and shows its error.
                onSuccess: () =>
                  qc.removeQueries({ queryKey: qk.workspace(workspace.id) }),
              })
            }
            open={confirmDelete}
            title={m.workspace_delete_confirm_title({ name: workspace.name })}
          />
        </>
      )}
    </div>
  );
}

export function WorkspaceCardSkeleton() {
  return (
    <div className="@container">
      <Skeleton className="@min-[200px]:aspect-[16/10] aspect-[3/2] min-h-26 rounded-card" />
    </div>
  );
}

export function WorkspaceCardFace({
  workspace,
  ownerId,
  cover,
}: {
  workspace: Pick<Workspace, 'name' | 'privacy' | 'topicCount'> & {
    tags: { value: string }[];
  };
  ownerId: string;
  cover?: CoverConfig | null;
}) {
  const topics = workspace.topicCount;
  const count =
    topics === 1
      ? m.workspace_card_one_topic()
      : m.workspace_card_topics({ count: String(topics) });
  const visibility =
    workspace.privacy === 'public'
      ? m.share_public()
      : workspace.privacy === 'private'
        ? m.share_private()
        : m.workspace_privacy_shared();
  return (
    <div className="@container w-full">
      <CollectionCardFace
        actions
        cover={cover}
        header={
          <>
            <span className="shrink-0">{visibility}</span>
            {workspace.tags.length > 0 && (
              <span className="truncate font-normal opacity-85">
                {workspace.tags.map((tag) => '#' + tag.value).join('  ')}
              </span>
            )}
          </>
        }
        id={ownerId}
        kind="workspace"
        line={m.explore_kind_workspace() + ' · ' + count}
        name={workspace.name}
      />
    </div>
  );
}
