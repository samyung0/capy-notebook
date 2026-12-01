import { type RefObject, useState } from 'react';
import { useMe, useWorkspaceMCPCalls } from '@/api/hooks';
import type { MCPWorkspaceCall } from '@/api/types';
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
import { appLabel, callAction, callTime } from './labels';

const ALL = 'all';

/** The dialog scrolls its body from sm and its whole card on phones; against
 * the viewport the list's end loads the next page once either reaches it. */
const VIEWPORT: RefObject<Element | null> = { current: null };

type Option = { label: string; value: string };

/** Members (you first) and apps in the order the loaded calls name them: the
 * log has no filters of its own, so the lists filter what has loaded and
 * ListEnd keeps loading while the end is in view. */
function filterOptions(calls: MCPWorkspaceCall[], meId: string | undefined) {
  const members = new Map<string, string>();
  const apps = new Map<string, string>();
  if (meId && calls.some((call) => call.userId === meId))
    members.set(meId, m.assignment_you());
  for (const call of calls) {
    if (!members.has(call.userId)) members.set(call.userId, call.userName);
    if (!apps.has(call.clientId)) apps.set(call.clientId, appLabel(call));
  }
  const options = (rows: Map<string, string>, all: string): Option[] => [
    { label: all, value: ALL },
    ...[...rows].map(([value, label]) => ({ label, value })),
  ];
  return {
    apps: options(apps, m.mcp_activity_all_apps()),
    members: options(members, m.members_all()),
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
 * days. Phones move the time under the row, after the app. */
export function AgentActivityTab({ workspaceId }: { workspaceId: string }) {
  const { data: me } = useMe();
  const {
    data: calls,
    error,
    fetchNextPage,
    hasNextPage,
    isError,
    isFetchingNextPage,
    isFetchNextPageError,
    refetch,
  } = useWorkspaceMCPCalls(workspaceId, { errorBoundary: false });
  const [member, setMember] = useState(ALL);
  const [app, setApp] = useState(ALL);
  if (!calls)
    return isError ? (
      <InlineErrorState
        className="py-6"
        errorId={unexpectedErrorId(error)}
        message={describeError(error).title}
        onRetry={() => void refetch()}
      />
    ) : (
      <SkeletonList count={6} rowHeight={52} />
    );
  const options = filterOptions(calls, me?.id);
  const shown = calls.filter(
    (call) =>
      (member === ALL || call.userId === member) &&
      (app === ALL || call.clientId === app)
  );
  return (
    <div className="flex flex-col gap-4 sm:gap-5">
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
      <div>
        {shown.length === 0 ? (
          <p className="py-8 text-center text-fg-muted">
            {calls.length === 0
              ? m.common_nothing_yet()
              : m.common_no_matches()}
          </p>
        ) : (
          <ul className="flex flex-col border-divider border-t">
            {shown.map((call, index) => {
              const appName = appLabel(call);
              const when = callTime(call.at);
              return (
                <li
                  className="flex items-start gap-2.5 border-divider border-b py-2.5 sm:items-center sm:gap-3"
                  // The log is append-only and its rows carry no id.
                  key={index}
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
                      <span className="text-fg-secondary">
                        {callAction(call.tool)}
                      </span>
                      {call.itemId && (
                        <>
                          {' '}
                          <span className="font-semibold">{call.itemId}</span>
                        </>
                      )}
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
      <p className="t-meta text-fg-muted">{m.mcp_activity_kept()}</p>
    </div>
  );
}
