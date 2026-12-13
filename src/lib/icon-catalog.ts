import type { Workspace } from '@/api/types';
import catalog from './icon-catalog.json';

export const iconStyles = catalog.styles;
export const iconUrl = (id: string) => `/icons/${id}.svg`;

export const workspaceIconUrl = ({
  iconImageUrl,
  iconId,
}: {
  iconImageUrl?: string;
  iconId: string;
}) => iconImageUrl || iconUrl(iconId);

export function findWorkspaceIcon(
  workspaces: readonly Pick<Workspace, 'id' | 'iconId' | 'iconImageUrl'>[],
  id?: string | null
) {
  const workspace = workspaces.find((w) => w.id === id);
  return workspace && workspaceIconUrl(workspace);
}
