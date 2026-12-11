import { useNavigate, useSearch } from '@tanstack/react-router';
import { useMemo } from 'react';
import { useWorkspaces } from '@/api/hooks';
import type { FileKind } from '@/api/types';
import { type FilterSection, toggleValue } from '@/components/app/ListToolbar';
import { fileKindLabel } from '@/features/files/fileKindLabel';
import { materialKindLabel } from '@/features/materials/MaterialListCard';
import { m } from '@/i18n';
import {
  CANVAS_KINDS,
  type CanvasKind,
  commaList,
  csv,
  FILE_KINDS,
  type FilesSearch,
  TRASH_KINDS,
  tabFilterParams,
} from '@/lib/listSearch';

/** Trash's and Canvas's filters (Epo 2026-11-26): a Kind section, then the
 * Files list's Location and Workspace sections, in the URL as Files keeps
 * them. Trash's kinds are what can be trashed, Canvas's its canvases and
 * drawings (Epo 2026-12-07). Returns the toolbar's sections, its reset, the
 * list's query, Canvas's picked kinds and whether any filter is on. */
export function useTabFilters(kinds: 'trash' | 'canvas') {
  const search = useSearch({ from: '/auth-shell/files' });
  const navigate = useNavigate({ from: '/files' });
  const setSearch = (patch: FilesSearch) =>
    void navigate({ replace: true, search: (prev) => ({ ...prev, ...patch }) });
  const { data: workspaces = [] } = useWorkspaces(
    { sort: 'accessed' },
    { errorBoundary: false }
  );
  const params = useMemo(() => tabFilterParams(search), [search]);
  // Canvas's are parsed with its tab, so the URL holds only those two.
  const picked =
    kinds === 'canvas' ? commaList(search.kind) : (params.kinds ?? []);
  const workspaceIds = params.workspaceIds ?? [];
  const { location } = search;
  const filters: FilterSection[] = [
    {
      key: 'kind',
      label: m.files_filter_kind(),
      onToggle: (value: string) =>
        setSearch({ kind: csv(toggleValue(picked, value)) }),
      options:
        kinds === 'canvas'
          ? [
              { label: m.files_canvas_canvases(), value: 'canvas' },
              { label: m.files_canvas_drawings(), value: 'drawing' },
            ]
          : TRASH_KINDS.map((kind) => ({
              label: (FILE_KINDS as readonly string[]).includes(kind)
                ? fileKindLabel(kind as FileKind)
                : materialKindLabel(kind as Exclude<typeof kind, FileKind>),
              value: kind,
            })),
      selected: picked,
    },
    {
      key: 'location',
      label: m.create_filter_location(),
      onToggle: () =>
        setSearch({
          location: location === 'workspace' ? undefined : 'workspace',
        }),
      options: [{ label: m.files_location_workspace(), value: 'workspace' }],
      selected: location === 'workspace' ? ['workspace'] : [],
    },
    {
      emptyLabel: m.common_nothing_yet(),
      key: 'workspace',
      label: m.files_filter_workspace(),
      onToggle: (value) =>
        setSearch({ workspace: csv(toggleValue(workspaceIds, value)) }),
      options: workspaces.map((ws) => ({ label: ws.name, value: ws.id })),
      selected: workspaceIds,
    },
  ];
  return {
    filtered: picked.length > 0 || workspaceIds.length > 0 || !!location,
    filters,
    params,
    reset: () =>
      setSearch({ kind: undefined, location: undefined, workspace: undefined }),
    /** Canvas's kinds to list: both when neither is picked. */
    shows: (picked.length ? picked : CANVAS_KINDS) as readonly CanvasKind[],
    workspaces,
  };
}
