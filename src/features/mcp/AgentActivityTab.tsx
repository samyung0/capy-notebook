import { useState } from 'react';
import {
  useMe,
  useWorkspaceMCPCallFilters,
  useWorkspaceMCPCalls,
} from '@/api/hooks';
import type { MCPCallFilterOptions } from '@/api/types';
import { InlineErrorState } from '@/components/app/ErrorState';
import { ListEnd } from '@/components/app/ListEnd';
import { Avatar } from '@/components/ui/Avatar';
import { SkeletonList } from '@/components/ui/feedback';
import { InputTitle } from '@/components/ui/Input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/Select';
import { m } from '@/i18n';
import { describeError, unexpectedErrorId } from '@/lib/errors';
import { CallText, VIEWPORT } from './CallText';
import { appLabel, callTime } from './labels';

const ALL = 'all';

type Option = { label: string; value: string };

/** Members (you first, then by name) and apps from the filters route: every
 * one with a call in the last 30 days, loaded or not. */
function filterOptions(
  filters: MCPCallFilterOptions | undefined,
  meId: string | undefined
) {
  const members = filters?.members ?? [];
  const you = members.find(({ userId }) => userId === meId);
  return {
    apps: [
      { label: m.mcp_activity_all_apps(), value: ALL },
      ...(filters?.apps ?? []).map((app) => ({
        label: appLabel(app),
        value: app.clientId,
      })),
    ],
    members: [
      { label: m.members_all(), value: ALL },
      ...(you ? [{ label: m.assignment_you(), value: you.userId }] : []),
      ...members
        .filter((member) => member !== you)
        .map(({ userId, userName }) => ({ label: userName, value: userId })),
    ],
  };
}

function Filter({
  label,
  onChange,
  options,
  value,
}: {
  label: string;
  onChange: (value: string) => void;
  options: Option[];
  value: string;
}) {
  return (
    <div className="flex min-w-0 flex-1 flex-col gap-1.5 sm:w-56 sm:flex-none">
      <InputTitle>{label}</InputTitle>
      <Select onValueChange={onChange} value={value}>
        <SelectTrigger aria-label={label}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {options.map((option) => (
            <SelectItem key={option.value} value={option.value}>
              {option.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}

/** Workspace settings → Agent activity (Epo 2026-12-01, mock A), for the
 * owner: every outside agent's call in the workspace, newest first, kept 30
 * days. Member and App narrow the list on the server. The list scrolls by
 * itself under the filters, so the line about the 30 days shows however many
 * pages it loads. Phones move the time under the row, after the app. */
export function AgentActivityTab({ workspaceId }: { workspaceId: string }) {
  const { data: me } = useMe();
  const [member, setMember] = useState(ALL);
  const [app, setApp] = useState(ALL);
  const filtered = member !== ALL || app !== ALL;
  const { data: filters } = useWorkspaceMCPCallFilters(workspaceId, {
    errorBoundary: false,
  });
  const {
    data: calls,
    error,
    fetchNextPage,
    hasNextPage,
    isError,
    isFetchingNextPage,
    isFetchNextPageError,
    refetch,
  } = useWorkspaceMCPCalls(
    workspaceId,
    {
      clientId: app === ALL ? undefined : app,
      userId: member === ALL ? undefined : member,
    },
    { errorBoundary: false }
  );
  const options = filterOptions(filters, me?.id);
  return (
    <div className="flex max-h-full flex-col gap-4 sm:gap-5">
      <div className="flex gap-3">
        <Filter
          label={m.members_col_member()}
          onChange={setMember}
          options={options.members}
          value={member}
        />
        <Filter
          label={m.mcp_activity_app()}
          onChange={setApp}
          options={options.apps}
          value={app}
        />
      </div>
      {calls ? (
        // Its scrollbar at the card's edge, where the pane's was.
        <div className="-mr-4 min-h-0 overflow-y-auto pr-4 sm:-mr-5.5 sm:pr-5.5">
          {calls.length === 0 ? (
            <p className="py-8 text-center text-fg-muted">
              {filtered ? m.common_no_matches() : m.common_nothing_yet()}
            </p>
          ) : (
            <ul className="flex flex-col border-divider border-t">
              {calls.map((call) => {
                const appName = appLabel(call);
                const when = callTime(call.at);
                return (
                  <li
                    className="flex items-start gap-2.5 border-divider border-b py-2.5 sm:items-center sm:gap-3"
                    key={call.id}
                  >
                    <Avatar
                      aria-hidden
                      className="size-7 text-[11px] sm:size-8 sm:text-xs"
                      name={call.userName}
                    />
                    <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                      <p className="sm:truncate">
                        <span className="font-semibold">
                          {call.userId === me?.id
                            ? m.assignment_you()
                            : call.userName}
                        </span>{' '}
                        <CallText call={call} />
                      </p>
                      <div className="t-meta flex items-center gap-1.5 text-fg-muted">
                        <Avatar
                          aria-hidden
                          className="size-4 rounded-sm bg-overlay-hover font-extrabold text-[10px] text-fg"
                          name={appName.slice(0, 1)}
                        />
                        <span className="min-w-0">
                          {appName}
                          <span className="sm:hidden"> · {when}</span>
                        </span>
                      </div>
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
          className="py-6"
          errorId={unexpectedErrorId(error)}
          message={describeError(error).title}
          onRetry={() => void refetch()}
        />
      ) : (
        <SkeletonList count={6} rowHeight={52} />
      )}
      <p className="t-meta text-fg-muted">{m.mcp_activity_kept()}</p>
    </div>
  );
}
