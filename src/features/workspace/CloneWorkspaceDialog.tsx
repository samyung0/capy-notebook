import { useNavigate } from '@tanstack/react-router';
import { useMemo } from 'react';
import { useCloneWorkspace } from '@/api/hooks';
import type { Workspace } from '@/api/types';
import { userToast } from '@/components/ui/userToast';
import { m } from '@/i18n';
import { trackItemCloned } from '@/lib/analytics';
import { shownCover, storedCover } from '@/lib/coverArt';
import { cloneErrorMessage } from './CloneItemDialog';
import { WorkspaceFormDialog } from './WorkspaceFormDialog';

/** The toast after a clone: a warning when it left files out. */
export function clonedToast(skippedMaterials: number) {
  return skippedMaterials > 0
    ? { title: m.workspace_cloned_skipped(), variant: 'warning' as const }
    : { title: m.workspace_cloned(), variant: 'success' as const };
}

/** Clone asks for the copy's name, description, icon, tags and cover,
 * prefilled from the source, and opens the copy once it exists; a refusal
 * shows in the form. Files the copy leaves out (stored content the current
 * rules refuse, a file past the cloner's per-file cap) make the toast say
 * some files were not copied (Epo 2026-10-20). */
export function CloneWorkspaceDialog({
  open,
  setOpen,
  workspace,
  onCloned,
}: {
  open: boolean;
  setOpen: (open: boolean) => void;
  workspace: Pick<
    Workspace,
    | 'topicCount'
    | 'cover'
    | 'description'
    | 'iconId'
    | 'iconAsset'
    | 'iconImageUrl'
    | 'id'
    | 'isOwner'
    | 'name'
    | 'tags'
  >;
  /** Runs before the app opens the copy. */
  onCloned?: () => void;
}) {
  const navigate = useNavigate();
  const { mutateAsync: cloneWorkspace } = useCloneWorkspace({
    errorToast: false,
  });
  // No id: the copy's cover art previews and saves with a fresh seed. An
  // image cover whose image is gone starts as none.
  const draft = useMemo(
    () => ({
      cover: shownCover(workspace.cover),
      description: workspace.description,
      iconAsset: workspace.iconAsset,
      iconId: workspace.iconId,
      iconImageUrl: workspace.iconImageUrl,
      // An owner's copy sits next to the source, so its name tells them apart.
      name: workspace.isOwner
        ? m.copy_name({ name: workspace.name })
        : workspace.name,
      // Tag ids are the source owner's; the copy reuses or creates by value.
      tags: workspace.tags.map(({ value }) => ({ value })),
      topicCount: workspace.topicCount,
    }),
    [workspace]
  );
  return (
    <WorkspaceFormDialog
      errorMessage={cloneErrorMessage}
      mode="clone"
      onSubmit={async ({ cover, ...values }) => {
        const { skippedMaterials, workspace: cloned } = await cloneWorkspace({
          body: { ...values, ...(cover ? { cover: storedCover(cover) } : {}) },
          id: workspace.id,
        });
        trackItemCloned('workspace');
        userToast(clonedToast(skippedMaterials));
        onCloned?.();
        await navigate({
          params: { workspaceId: cloned.id },
          to: '/workspaces/$workspaceId',
        });
      }}
      open={open}
      setOpen={setOpen}
      workspace={draft}
    />
  );
}
