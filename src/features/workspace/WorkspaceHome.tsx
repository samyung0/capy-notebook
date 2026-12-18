import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import { useWorkspaceDashboard, useWorkspaceRecent } from '@/api/hooks';
import type { Workspace } from '@/api/types';
import { SearchDialog } from '@/components/app/SearchDialog';
import { FileIcon } from '@/components/ui/FileIcon';
import { Icon, type IconName } from '@/components/ui/Icon';
import { ToolbarButton } from '@/components/ui/ToolbarButton';
import { recentIcon, recentSearch } from '@/features/home/RecentItemsCard';
import { mergeRecentItems } from '@/features/home/recentItems';
import { useAssignmentCount } from '@/features/study/assignments/useAssignmentCount';
import { m } from '@/i18n';
import { shortTime } from './WorkspaceDashboard';
import { type WorkspaceSection, workspaceSections } from './WorkspaceRail';

/** How many recent files the home lists (board A1). */
const RECENT = 3;

function SectionButton({
  count,
  icon,
  label,
  onClick,
  onPreload,
}: {
  count?: number;
  icon: IconName;
  label: string;
  onClick: () => void;
  onPreload?: () => void;
}) {
  return (
    <button
      className="nav-row-spacing flex w-full shrink-0 items-center rounded-button text-left font-semibold text-sm leading-(--body-line-height) outline-none hover:bg-page-hover focus-visible:ring-2 focus-visible:ring-action"
      onClick={onClick}
      onFocus={onPreload}
      onPointerEnter={onPreload}
      type="button"
    >
      <Icon className="shrink-0" name={icon} size={19} />
      <span className="min-w-0 flex-1 translate-y-px truncate">{label}</span>
      {!!count && (
        <span className="min-w-4.5 shrink-0 rounded-full bg-solid-error px-1 text-center font-bold text-white text-xs leading-4.5">
          {count}
        </span>
      )}
    </button>
  );
}

/** Phones open here in place of the rail. Each page's Back returns here. */
export function WorkspaceHome({
  onPreload,
  onSelect,
  onSettings,
  workspace,
}: {
  onPreload: (section: WorkspaceSection) => void;
  onSelect: (section: WorkspaceSection) => void;
  /** Opens Workspace settings, for whoever has them. */
  onSettings?: () => void;
  workspace: Pick<Workspace, 'id' | 'kind' | 'name' | 'role'>;
}) {
  const { data } = useWorkspaceDashboard(workspace.id);
  const { data: recent } = useWorkspaceRecent(workspace.id);
  const assignmentCount = useAssignmentCount(workspace);
  const items = mergeRecentItems(
    recent?.files ?? [],
    recent?.materials ?? [],
    RECENT
  );
  const meta = data
    ? [
        data.ownerName,
        data.members === 1
          ? m.workspace_members_one()
          : m.workspace_members_count({ count: data.members }),
      ].join(' · ')
    : '';
  return (
    // Room under the list for the floating chat button.
    <div className="flex min-h-0 flex-1 flex-col overflow-auto pb-24">
      <header className="flex flex-col gap-0.5 px-4 pt-4 pb-2">
        <h1 className="t-large-card-title truncate">{workspace.name}</h1>
        <span className="t-meta min-h-[1lh] text-fg-muted">{meta}</span>
      </header>
      <nav
        aria-label={m.workspace_rail_label()}
        className="nav-row-gap flex flex-col flat:px-2 px-1"
      >
        {workspaceSections(workspace).map((section) => (
          <SectionButton
            count={section.value === 'todo' ? assignmentCount : undefined}
            icon={section.icon}
            key={section.value}
            label={section.label}
            onClick={() => onSelect(section.value)}
            onPreload={() => onPreload(section.value)}
          />
        ))}
      </nav>
      {items.length > 0 && (
        <section className="nav-row-gap mt-3 flex flex-col border-divider border-t flat:px-2 px-1 pt-3">
          <h2 className="t-meta flat:px-2 px-3 font-semibold text-fg-muted">
            {m.dashboard_recent_files()}
          </h2>
          {items.map((item) => (
            <Link
              className="nav-row-spacing flex items-center rounded-button text-sm outline-none hover:bg-page-hover focus-visible:ring-2 focus-visible:ring-action"
              key={`${item.kind}-${item.id}`}
              params={{ workspaceId: workspace.id }}
              preload="intent"
              search={recentSearch(item)}
              to="/workspaces/$workspaceId"
            >
              <FileIcon
                className="size-[19px] shrink-0"
                name={recentIcon(item)}
              />
              <span className="min-w-0 flex-1 truncate">{item.title}</span>
              <span className="t-meta shrink-0 text-fg-muted">
                {shortTime(item.createdAt)}
              </span>
            </Link>
          ))}
        </section>
      )}
      {onSettings && (
        <div className="mt-auto border-divider border-t flat:px-2 px-1 pt-1">
          <SectionButton
            icon="settings"
            label={m.workspace_settings()}
            onClick={onSettings}
          />
        </div>
      )}
    </div>
  );
}

/** Search in the workspace home's header (board A1): the app's search, which
 * the sidebar holds wider. */
export function HomeSearchButton() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <ToolbarButton label={m.nav_search()} onClick={() => setOpen(true)}>
        <Icon name="search" />
      </ToolbarButton>
      <SearchDialog open={open} setOpen={setOpen} />
    </>
  );
}
