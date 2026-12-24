import { useQuery } from '@tanstack/react-query';
import type { ComponentProps } from 'react';
import { filmsShownInQuery } from '@/api/hooks';
import type { Workspace } from '@/api/types';
import { ConfirmDialog } from '@/components/ui/Dialog';
import { FormAlert } from '@/components/ui/FormAlert';
import { filmWarning } from '@/features/films/filmWarning';
import { m } from '@/i18n';
import { errorCopy } from '@/lib/errors';

/** Confirms deleting a workspace for good, saying first where its films are
 * shown outside it (Epo 2026-12-24, "warn for any item"). */
export function WorkspaceDeleteDialog({
  children,
  workspace,
  ...props
}: Omit<
  ComponentProps<typeof ConfirmDialog>,
  'body' | 'confirmLabel' | 'disabled' | 'title'
> & { workspace: Pick<Workspace, 'id' | 'name'> }) {
  const { data: shownIn, error } = useQuery({
    ...filmsShownInQuery({ workspaceId: workspace.id }),
    enabled: props.open,
  });
  const warning = filmWarning(shownIn, 'workspace');
  return (
    <ConfirmDialog
      {...props}
      body={warning ?? m.workspace_delete_confirm_body()}
      confirmLabel={m.trash_delete_forever()}
      disabled={shownIn === undefined}
      title={m.workspace_delete_confirm_title({ name: workspace.name })}
    >
      {warning && (
        <p className="mt-3 text-[0.9375rem] sm:text-base">
          {m.workspace_delete_confirm_body()}
        </p>
      )}
      <FormAlert
        message={error ? errorCopy(error, m.source_try_again()) : null}
      />
      {children}
    </ConfirmDialog>
  );
}
