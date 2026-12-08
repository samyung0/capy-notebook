import type { ReactNode } from 'react';
import { Icon } from '@/components/ui/Icon';
import { Menu } from '@/components/ui/Menu';
import { ToolbarButton } from '@/components/ui/ToolbarButton';
import {
  OfflineStatus,
  WorkspaceStatusButton,
} from '@/features/workspace/WorkspaceHealth';
import { m } from '@/i18n';
import { cn } from '@/lib/cn';
import { iconUrl } from '@/lib/icon-catalog';
import { useMediaQuery } from '@/lib/useMediaQuery';
import type { OneColumnChrome } from './CenterContentHeader';

// The center pane with no file open, apart from CenterContent: a workspace
// draws it at once and loads the open file's pane only when one opens
// (2026-12-03).

/** The one-column title: an icon and a name 10px apart, padded as the menu
 * buttons beside it. */
export function OneColumnTitle({ children }: { children: ReactNode }) {
  return (
    <span className="flex min-w-0 max-w-full items-center gap-2.5 px-1 py-1">
      {children}
    </span>
  );
}

/** The center pane with no file open: the workspace header over its page
 * (a phone's Dashboard or Study page) or a prompt to pick a file. */
export function EmptyCenter({
  actions,
  leading,
  oneColumn,
  page,
  workspaceId,
}: {
  /** Buttons before ⋮ (a phone's workspace home: Search). */
  actions?: ReactNode;
  leading?: ReactNode;
  oneColumn?: OneColumnChrome;
  page?: ReactNode;
  workspaceId: string;
}) {
  const sm = useMediaQuery('(min-width: 640px)');
  const menuItems = oneColumn
    ? [...oneColumn.addItems, ...oneColumn.settingsItems]
    : [];
  return (
    <>
      <div
        className={cn(
          // A tall page under it must not squeeze it (the Files view did).
          'flex h-12 shrink-0 items-center gap-1 border-divider border-b sm:h-15',
          // Workspace buttons at the edges sit as far in as a file header's.
          leading ? 'px-3' : 'px-2 sm:px-4',
          // As in a file header: the title pill's padding spaces it.
          !(leading && oneColumn) && 'sm:gap-2'
        )}
        data-center-header=""
        data-slot="center-header"
      >
        {leading === undefined ? (
          <>
            <Icon className="size-5.5" name="files" />
            <h2 className="t-subtitle translate-y-px truncate">--</h2>
          </>
        ) : (
          leading
        )}
        {oneColumn && (
          // Pulled in to a 10px ink gap after the back arrow, as in a file's.
          <h2
            className={cn('t-body min-w-0 font-semibold', leading && '-ml-2')}
          >
            <OneColumnTitle>
              {/* Sized as an open file's icon in the same spot. */}
              <img
                alt=""
                className="size-4.5 shrink-0 rounded-[4px] md:size-5"
                src={iconUrl(oneColumn.workspaceIconId)}
              />
              <span className="min-w-0 truncate">
                {oneColumn.workspaceName}
              </span>
            </OneColumnTitle>
          </h2>
        )}
        {!(oneColumn && !sm) && (
          <>
            <OfflineStatus />
            <WorkspaceStatusButton />
          </>
        )}
        {(actions || menuItems.length > 0) && (
          <div className="ml-auto flex items-center">
            {actions}
            {menuItems.length > 0 && (
              <Menu
                items={menuItems}
                trigger={
                  <ToolbarButton label={m.a11y_open_menu()}>
                    <Icon name="moreVertical" />
                  </ToolbarButton>
                }
              />
            )}
          </div>
        )}
      </div>
      {page && workspaceId ? (
        page
      ) : (
        <div className="grid flex-1 place-items-center p-4 sm:p-6">
          <PickAFile />
        </div>
      )}
    </>
  );
}

export function PickAFile() {
  return (
    <div className="flex flex-col items-center gap-3">
      <Icon className="non-scaling-svg size-8" name="files" />
      <p>{m.material_select()}</p>
    </div>
  );
}
