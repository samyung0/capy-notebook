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

const ROW =
  'flex h-12 w-full items-center gap-3.5 px-4 text-left font-medium text-base outline-none hover:bg-fg/4 focus-visible:bg-fg/6';

function SectionRow({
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
      className={ROW}
      onClick={onClick}
      onFocus={onPreload}
      onPointerEnter={onPreload}
      type="button"
    >
      <Icon className="shrink-0" name={icon} size={20} />
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {!!count && (
        <span className="min-w-5 rounded-full bg-solid-error px-1.5 text-center font-bold text-white text-xs leading-5">
          {count}
        </span>
      )}
    </button>
  );
}

/**
 * A phone's workspace landing (Epo 2026-12-08, board A1): with no rail, the
 * rail's pages are a list, then the recent files and Workspace settings. A row
 * opens its page, whose Back returns here; the Dashboard is one of the rows.
 */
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
      <header className="flex flex-col gap-1 px-4 pt-5 pb-3">
        <h1 className="t-page-title truncate">{workspace.name}</h1>
        <span className="t-meta min-h-[1lh] text-fg-muted">{meta}</span>
      </header>
      <nav aria-label={m.workspace_rail_label()} className="flex flex-col py-1">
        {workspaceSections(workspace).map((section) => (
          <SectionRow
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
        <section className="mt-2 flex flex-col border-divider border-t pt-3">
          <h2 className="t-meta px-4 pb-1 font-semibold text-fg-muted">
            {m.dashboard_recent_files()}
          </h2>
          {items.map((item) => (
            <Link
              className="flex h-11 items-center gap-3 px-4 text-base outline-none hover:bg-fg/4 focus-visible:bg-fg/6"
              key={`${item.kind}-${item.id}`}
              params={{ workspaceId: workspace.id }}
              preload="intent"
              search={recentSearch(item)}
              to="/workspaces/$workspaceId"
            >
              <FileIcon className="size-4.5 shrink-0" name={recentIcon(item)} />
              <span className="min-w-0 flex-1 truncate">{item.title}</span>
              <span className="t-meta shrink-0 text-fg-muted">
                {shortTime(item.createdAt)}
              </span>
            </Link>
          ))}
        </section>
      )}
      {onSettings && (
        <div className="mt-auto border-divider border-t pt-1">
          <SectionRow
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
