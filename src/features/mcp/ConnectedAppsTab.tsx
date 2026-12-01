import { useState } from 'react';
import { useMCPConnectionAction, useMCPConnections } from '@/api/hooks';
import type { MCPConnection } from '@/api/types';
import { ErrorState } from '@/components/app/ErrorState';
import { SettingRow, TabHeader } from '@/components/app/tabPanel';
import { Avatar } from '@/components/ui/Avatar';
import { Badge, type BadgeProps } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { SkeletonList } from '@/components/ui/feedback';
import { Menu } from '@/components/ui/Menu';
import { m } from '@/i18n';
import { unexpectedErrorId } from '@/lib/errors';
import {
  accessLabel,
  appHost,
  appLabel,
  lastUsedText,
  latestPerApp,
} from './labels';
import { RecentActivityDialog } from './RecentActivityDialog';

const STATES: Record<
  MCPConnection['state'],
  { label: () => string; tone: BadgeProps['tone'] }
> = {
  lapsed: { label: m.mcp_state_lapsed, tone: 'warning' },
  live: { label: m.mcp_state_live, tone: 'success' },
  revoked: { label: m.mcp_state_revoked, tone: 'page' },
};

function StateBadge({
  className,
  state,
}: {
  className: string;
  state: MCPConnection['state'];
}) {
  const { label, tone } = STATES[state];
  return (
    <Badge className={className} size="sm" tone={tone}>
      {label()}
    </Badge>
  );
}

/** Settings → Connected apps (Epo 2026-12-01, mock A): each outside agent
 * connected to the account, by its newest connection. Revoke while live and
 * Reconnect once revoked or lapsed, with no confirmation: Reconnect undoes a
 * Revoke. The row's menu opens its Recent activity. Phones move the state
 * chip to the line under the name. */
export function ConnectedAppsTab() {
  const { data, error, isError, refetch } = useMCPConnections({
    errorBoundary: false,
  });
  const { isPending, mutate, variables } = useMCPConnectionAction();
  const apps = data && latestPerApp(data);
  // The dialog keeps its app while it closes.
  const [activityApp, setActivityApp] = useState<MCPConnection>();
  const [activityOpen, setActivityOpen] = useState(false);
  return (
    <>
      <TabHeader title={m.settings_tab_connected_apps()} />
      {apps ? (
        apps.length === 0 ? (
          <p className="px-4 py-8 text-center text-fg-muted">
            {m.common_nothing_yet()}
          </p>
        ) : (
          <div className="flex flex-col gap-5 sm:gap-6">
            {apps.map((app) => {
              const label = appLabel(app);
              const live = app.state === 'live';
              return (
                <SettingRow
                  hint={
                    <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                      <StateBadge className="sm:hidden" state={app.state} />
                      <span>
                        {[
                          appHost(app),
                          accessLabel(app.scopes),
                          lastUsedText(app.lastUsedAt),
                        ]
                          .filter(Boolean)
                          .join(' · ')}
                      </span>
                    </span>
                  }
                  icon={
                    <Avatar
                      aria-hidden
                      className="size-8 rounded-button bg-surface-dark font-extrabold text-fg text-sm sm:size-9 sm:text-[15px]"
                      name={label.slice(0, 1)}
                      src={app.clientLogoUrl ?? undefined}
                    />
                  }
                  key={app.id}
                  title={
                    <span className="flex items-center gap-2">
                      <span className="truncate">{label}</span>
                      <StateBadge
                        className="hidden sm:inline-flex"
                        state={app.state}
                      />
                    </span>
                  }
                >
                  <div className="flex items-center gap-2">
                    <Button
                      className="px-4 sm:px-5"
                      disabled={isPending && variables?.id === app.id}
                      onClick={() =>
                        mutate({
                          action: live ? 'revoke' : 'reconnect',
                          id: app.id,
                        })
                      }
                      rounded="large"
                      variant={live ? 'danger-outline' : 'outline'}
                    >
                      {live ? m.mcp_revoke() : m.mcp_reconnect()}
                    </Button>
                    <Menu
                      className="w-52"
                      items={[
                        {
                          icon: 'clock',
                          label: m.mcp_recent_activity(),
                          onClick: () => {
                            setActivityApp(app);
                            setActivityOpen(true);
                          },
                        },
                      ]}
                      trigger={
                        // Revoke's outline, height and radius, square.
                        <Button
                          aria-label={m.a11y_more_actions()}
                          className="w-(--control-h) px-0"
                          iconLeft="moreVertical"
                          rounded="large"
                          variant="outline"
                        />
                      }
                    />
                  </div>
                </SettingRow>
              );
            })}
          </div>
        )
      ) : isError ? (
        <ErrorState
          className="py-16"
          errorId={unexpectedErrorId(error)}
          onRetry={() => void refetch()}
          title={m.mcp_apps_load_failed()}
          variant="panel"
        />
      ) : (
        <SkeletonList count={3} rowHeight={40} />
      )}
      {activityApp && (
        <RecentActivityDialog
          app={activityApp}
          onClose={() => setActivityOpen(false)}
          open={activityOpen}
        />
      )}
    </>
  );
}
