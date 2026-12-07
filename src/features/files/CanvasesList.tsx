import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import { linkOptions } from '@tanstack/react-router';
import { type ReactNode, useState } from 'react';
import { type CanvasListItem, canvasesQuery } from '@/api/canvas';
import { qk } from '@/api/client';
import { useDeleteMaterial } from '@/api/hooks';
import { pagedRows } from '@/api/paged';
import { ErrorState } from '@/components/app/ErrorState';
import {
  ItemCard,
  ItemList,
  ItemSkeletonGrid,
} from '@/components/app/ItemCard';
import { ListEnd } from '@/components/app/ListEnd';
import { ListToolbar, type ListView } from '@/components/app/ListToolbar';
import { PageBody } from '@/components/app/layout';
import { QueryPausedState } from '@/components/app/QueryPausedState';
import { TrashConfirmDialog } from '@/components/app/TrashConfirmDialog';
import { SkeletonCardGrid } from '@/components/ui/feedback';
import { Menu } from '@/components/ui/Menu';
import { useTabFilters } from '@/features/files/tabFilters';
import { relativeTime } from '@/features/materials/MaterialListCard';
import { m } from '@/i18n';
import { describeError } from '@/lib/errors';
import { materialIconName } from '@/lib/fileIcons';
import { waitsForConnection } from '@/lib/online';

/** A canvas's own page: its workspace's Canvas, or the account's. */
const canvasLink = (canvas: CanvasListItem) =>
  canvas.workspaceId
    ? linkOptions({
        params: { workspaceId: canvas.workspaceId },
        search: { c: canvas.id, view: 'canvas' },
        to: '/workspaces/$workspaceId',
      })
    : linkOptions({ search: { c: canvas.id }, to: '/canvas' });

/**
 * Files › Canvas › Canvases (Epo 2026-12-07, B): the caller's canvases, their
 * own and the ones they made in workspaces, latest saved first, under the
 * tab's Location and Workspace filters. Each opens on its own canvas page;
 * its ⋮ moves it to the Trash. The filters sort the pages already loaded, and
 * the list's end loads more while it shows.
 */
export function CanvasesList({
  before,
  onViewChange,
  view,
}: {
  /** The Canvases / Drawings switch. */
  before: ReactNode;
  onViewChange: (view: ListView) => void;
  view: ListView;
}) {
  const tab = useTabFilters();
  const qc = useQueryClient();
  const {
    data,
    error,
    fetchNextPage,
    fetchStatus,
    hasNextPage,
    isError,
    isFetchNextPageError,
    isFetchingNextPage,
    isLoading,
    refetch,
  } = useInfiniteQuery({ ...canvasesQuery(), select: pagedRows });
  const {
    error: removeError,
    isPending: removing,
    mutateAsync: remove,
    reset: resetRemove,
  } = useDeleteMaterial('');
  const [trashing, setTrashing] = useState<CanvasListItem | null>(null);
  const { locations, workspaceIds } = tab.params;
  const items = (data ?? []).filter(
    ({ workspaceId }) =>
      (!locations || !!workspaceId) &&
      (!workspaceIds || (!!workspaceId && workspaceIds.includes(workspaceId)))
  );
  const closeTrash = () => {
    setTrashing(null);
    resetRemove();
  };

  if (waitsForConnection(fetchStatus, data)) return <QueryPausedState />;
  if (isError && !data) {
    return (
      <ErrorState
        className="py-16"
        description={describeError(error).description}
        icon={describeError(error).icon}
        onRetry={() => refetch()}
        title={m.files_canvases_load_failed()}
        variant="panel"
      />
    );
  }
  return (
    <>
      <ListToolbar
        before={before}
        filters={tab.filters}
        onResetFilters={tab.reset}
        onViewChange={onViewChange}
        view={view}
      />
      <PageBody belowToolbar>
        <div className="flex flex-col gap-3">
          {isLoading ? (
            view === 'grid' ? (
              <ItemSkeletonGrid count={8} />
            ) : (
              <SkeletonCardGrid cardHeight={76} count={3} />
            )
          ) : items.length === 0 && !hasNextPage ? (
            <p className="text-fg-muted">
              {tab.filtered ? m.common_no_matches() : m.files_canvases_empty()}
            </p>
          ) : (
            <ItemList
              columns={[
                m.list_col_name(),
                m.create_filter_workspace(),
                m.list_col_details(),
                m.note_info_updated(),
              ]}
              view={view}
            >
              {items.map((canvas) => (
                <ItemCard
                  actions={
                    <Menu
                      items={[
                        {
                          danger: true,
                          icon: 'trash',
                          label: m.action_delete(),
                          onClick: () => setTrashing(canvas),
                        },
                      ]}
                    />
                  }
                  details={
                    canvas.shared ? m.content_shared_with_members() : undefined
                  }
                  icon={materialIconName('canvas')}
                  key={canvas.id}
                  link={canvasLink(canvas)}
                  meta={relativeTime(canvas.updatedAt)}
                  title={canvas.title}
                  view={view}
                  workspace={canvas.workspaceName}
                  workspaceIconId={canvas.workspaceIconId}
                />
              ))}
            </ItemList>
          )}
          <ListEnd
            fetchNextPage={fetchNextPage}
            hasNextPage={hasNextPage}
            isFetchingNextPage={isFetchingNextPage}
            isFetchNextPageError={isFetchNextPageError}
          />
        </div>
      </PageBody>
      <TrashConfirmDialog
        error={removeError ? describeError(removeError).title : null}
        isSubmitting={removing}
        name={trashing?.title ?? ''}
        onClose={closeTrash}
        onConfirm={() => {
          if (!trashing) return;
          remove(trashing.id)
            .then(() => {
              closeTrash();
              return qc.invalidateQueries({ queryKey: qk.canvases });
            })
            // Refused: shown in the dialog, the canvas still listed.
            .catch(() => undefined);
        }}
        open={!!trashing}
      />
    </>
  );
}
