import { useState } from 'react';
import { useMCPConnectionAction, useMCPConnections } from '@/api/hooks';
import type { MCPConnection } from '@/api/types';
import { ErrorState } from '@/components/app/ErrorState';
import { SettingRow, TabHeader } from '@/components/app/tabPanel';
import { Badge, type BadgeProps } from '@/components/ui/Badge';
import { SkeletonList } from '@/components/ui/feedback';
import { Menu } from '@/components/ui/Menu';
import { m } from '@/i18n';
import { unexpectedErrorId } from '@/lib/errors';
import { AppLogo } from './AppLogo';
import { ConnectAgent } from './ConnectAgent';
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

/** Settings → Connected apps (Epo 2026-12-01, mock A): Connect an agent where
 * the deployment serves MCP, then each outside agent connected to the
 * account, by its newest connection. The row's menu opens
 * its Recent activity and holds Revoke while live, Reconnect once revoked or
 * lapsed (Epo 2026-12-03), with no confirmation: Reconnect undoes a Revoke.
 * Phones move the state chip to the line under the name. */
export function ConnectedAppsTab() {
  const { data, error, isError, refetch } = useMCPConnections({
    errorBoundary: false,
  });
  const { isPending, mutate, variables } = useMCPConnectionAction();
  const apps = data && latestPerApp(data.connections);
  // Recent activity's app while its dialog is open.
  const [activityApp, setActivityApp] = useState<MCPConnection>();
  return (
    <>
      <TabHeader title={m.settings_tab_connected_apps()} />
      {data?.url && (
        <>
          <ConnectAgent url={data.url} />
          <div className="my-6 border-divider border-t sm:my-7" />
        </>
      )}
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
                    <AppLogo
                      app={app}
                      className="size-8 rounded-button bg-surface-dark font-extrabold text-fg text-sm sm:size-9 sm:text-[15px]"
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
                  <Menu
                    className="w-52"
                    items={[
                      {
                        icon: 'clock',
                        label: m.mcp_recent_activity(),
                        onClick: () => setActivityApp(app),
                      },
                      live
                        ? {
                            danger: true,
                            disabled: isPending && variables?.id === app.id,
                            icon: 'unlink',
                            label: m.mcp_revoke(),
                            onClick: () =>
                              mutate({ action: 'revoke', id: app.id }),
                            separated: true,
                          }
                        : {
                            disabled: isPending && variables?.id === app.id,
                            icon: 'link',
                            label: m.mcp_reconnect(),
                            onClick: () =>
                              mutate({ action: 'reconnect', id: app.id }),
                            separated: true,
                          },
                    ]}
                  />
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
          onClose={() => setActivityApp(undefined)}
        />
      )}
    </>
  );
}
