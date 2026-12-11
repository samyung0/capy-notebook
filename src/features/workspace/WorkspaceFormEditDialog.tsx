import type { UpdateWorkspaceReq, Workspace } from '@/api/types';
import { coverPatch } from '@/lib/coverArt';
import { WorkspaceFormDialog } from './WorkspaceFormDialog';

export function WorkspaceFormEditDialog({
  onSubmit,
  ...props
}: {
  embedded?: boolean;
  open: boolean;
  setOpen: (open: boolean) => void;
  workspace: Workspace;
  onSubmit: (values: UpdateWorkspaceReq) => Promise<Workspace | void>;
}) {
  return (
    <WorkspaceFormDialog
      {...props}
      mode="edit"
      // The cover goes out only when changed (submittedValues), None as
      // clearCover (coverPatch). The kind is fixed at creation (Epo
      // 2026-12-01), so it never goes out.
      onSubmit={({ cover, kind: _kind, ...values }) =>
        onSubmit({
          ...values,
          tags: values.tags ?? [],
          ...(cover === undefined ? {} : coverPatch(cover)),
        })
      }
    />
  );
}
