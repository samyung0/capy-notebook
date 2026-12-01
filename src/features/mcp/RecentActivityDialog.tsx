import { useMCPConnectionCalls } from '@/api/hooks';
import type { MCPConnection } from '@/api/types';
import { InlineErrorState } from '@/components/app/ErrorState';
import { ListEnd } from '@/components/app/ListEnd';
import { Avatar } from '@/components/ui/Avatar';
import { SimpleDialog } from '@/components/ui/Dialog';
import { SkeletonList } from '@/components/ui/feedback';
import { m } from '@/i18n';
import { describeError, unexpectedErrorId } from '@/lib/errors';
import { CallText, VIEWPORT } from './CallText';
import { appLabel, callPlace, recentTime } from './labels';

/** Connected apps → a row's Recent activity (Epo 2026-12-01, mock
 * ConnectedActivity): the user's own calls through the app, across their
 * connections to it, newest first, in every workspace and outside them.
 * Mounted while open. The list scrolls by itself, so "Kept for 30 days."
 * shows however many pages it loads. Phones move the time to the line under
 * the row, after the workspace, as Agent activity does. */
export function RecentActivityDialog({
  app,
  onClose,
}: {
  app: MCPConnection;
  onClose: () => void;
}) {
  const label = appLabel(app);
  const {
    data: calls,
    error,
    fetchNextPage,
    hasNextPage,
    isError,
    isFetchingNextPage,
    isFetchNextPageError,
    refetch,
  } = useMCPConnectionCalls(app.id, { errorBoundary: false });
  return (
    <SimpleDialog
      onClose={onClose}
      open
      title={
        <span className="flex min-w-0 items-center gap-3">
          <Avatar
            aria-hidden
            className="size-8 shrink-0 rounded-button bg-surface-dark font-extrabold text-fg text-sm"
            name={label.slice(0, 1)}
            src={app.clientLogoUrl ?? undefined}
          />
          <span className="truncate">{label}</span>
        </span>
      }
      width={600}
    >
      {calls ? (
        // Its scrollbar at the card's edge.
        <div className="-mr-4 min-h-0 overflow-y-auto pr-4 sm:mt-4 sm:-mr-5.5 sm:pr-5.5">
          {calls.length === 0 ? (
            <p className="py-8 text-center text-fg-muted">
              {m.common_nothing_yet()}
            </p>
          ) : (
            <ul className="flex flex-col border-divider border-t">
              {calls.map((call) => {
                const when = recentTime(call.at);
                return (
                  <li
                    className="flex items-center gap-4 border-divider border-b py-3"
                    key={call.id}
                  >
                    <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                      <p className="sm:truncate">
                        <CallText call={call} />
                      </p>
                      <p className="t-meta text-fg-muted">
                        {callPlace(call)}
                        <span className="sm:hidden"> · {when}</span>
                      </p>
                    </div>
                    <span className="t-meta hidden shrink-0 text-fg-muted sm:block">
                      {when}
                    </span>
                  </li>
                );
              })}
            </ul>
          )}
          <ListEnd
            fetchNextPage={fetchNextPage}
            hasNextPage={hasNextPage}
            isFetchingNextPage={isFetchingNextPage}
            isFetchNextPageError={isFetchNextPageError}
            root={VIEWPORT}
          />
        </div>
      ) : isError ? (
        <InlineErrorState
          className="py-6 sm:mt-4"
          errorId={unexpectedErrorId(error)}
          message={describeError(error).title}
          onRetry={() => void refetch()}
        />
      ) : (
        <SkeletonList className="sm:mt-4" count={6} rowHeight={52} />
      )}
      <p className="t-meta pt-4 text-fg-muted">{m.mcp_recent_kept()}</p>
    </SimpleDialog>
  );
}
