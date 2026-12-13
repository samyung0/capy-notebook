import { lazy, type ReactNode, Suspense, useEffect } from 'react';
import { useMaterial } from '@/api/hooks';
import { InlineErrorState } from '@/components/app/ErrorState';
import { SimpleDialog } from '@/components/ui/Dialog';
import { Spinner } from '@/components/ui/feedback';
import { m } from '@/i18n';
import { describeError, unexpectedErrorId } from '@/lib/errors';

const Details = lazy(() =>
  import('./ItemDetailsDialog').then(({ ItemDetailsDialog }) => ({
    default: ItemDetailsDialog,
  }))
);

/** Workspace tree refs only carry the item identity. Files opens ItemDetailsDialog directly.
 * A failed read stays open with Retry (Epo 2026-12-14); it closes only when the
 * read says the caller cannot edit. */
export function MaterialSettings({
  id,
  onClose,
}: {
  id: string;
  onClose: () => void;
}) {
  const { data, error, isError, isFetching, refetch } = useMaterial(id, {
    errorBoundary: false,
  });
  const denied = data && !data.capabilities.canEdit;
  useEffect(() => {
    if (denied) onClose();
  }, [denied, onClose]);
  if (denied) return null;
  const dialog = (body: ReactNode) => (
    <SimpleDialog onClose={onClose} open title={m.profile_menu_settings()}>
      {body}
    </SimpleDialog>
  );
  const loading = dialog(<Spinner />);
  if (!data)
    return isError && !isFetching
      ? dialog(
          <InlineErrorState
            className="py-6"
            errorId={unexpectedErrorId(error)}
            message={describeError(error).title}
            onRetry={() => void refetch()}
          />
        )
      : loading;
  return (
    <Suspense fallback={loading}>
      <Details material={data} onClose={onClose} />
    </Suspense>
  );
}
