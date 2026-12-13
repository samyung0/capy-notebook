import { lazy, Suspense, useEffect } from 'react';
import { useMaterial } from '@/api/hooks';
import { SimpleDialog } from '@/components/ui/Dialog';
import { Spinner } from '@/components/ui/feedback';
import { m } from '@/i18n';

const Details = lazy(() =>
  import('./ItemDetailsDialog').then(({ ItemDetailsDialog }) => ({
    default: ItemDetailsDialog,
  }))
);

/** Workspace tree refs only carry the item identity. Files opens ItemDetailsDialog directly. */
export function MaterialSettings({
  id,
  onClose,
}: {
  id: string;
  onClose: () => void;
}) {
  const { data, isError } = useMaterial(id, { errorBoundary: false });
  const denied = data && !data.capabilities.canEdit;
  useEffect(() => {
    if (isError || denied) onClose();
  }, [denied, isError, onClose]);
  if (isError || denied) return null;
  const loading = (
    <SimpleDialog onClose={onClose} open title={m.profile_menu_settings()}>
      <Spinner />
    </SimpleDialog>
  );
  if (!data) return loading;
  return (
    <Suspense fallback={loading}>
      <Details material={data} onClose={onClose} />
    </Suspense>
  );
}
