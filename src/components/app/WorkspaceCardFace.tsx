import type { CoverConfig, Workspace } from '@/api/types';
import { Icon } from '@/components/ui/Icon';
import { m } from '@/i18n';
import { CollectionCardFace } from './CollectionCardFace';

export const workspaceFileCount = (count: number) =>
  count === 1
    ? m.explore_one_file()
    : m.explore_files({ count: String(count) });

export function WorkspaceCardFace({
  workspace,
  ownerId,
  cover,
}: {
  workspace: Pick<Workspace, 'name' | 'privacy' | 'fileCount' | 'author'> & {
    tags: { value: string }[];
  };
  ownerId: string;
  cover?: CoverConfig | null;
}) {
  const visibility = {
    link: { icon: 'link', label: m.workspace_privacy_shared() },
    private: { icon: 'lock', label: m.share_private() },
    public: { icon: 'globe', label: m.share_public() },
  } as const;
  const access = visibility[workspace.privacy];
  const tags = workspace.tags.map((tag) => '#' + tag.value).join('  ');
  return (
    <div className="@container w-full">
      <CollectionCardFace
        actions
        author={workspace.author}
        cover={cover}
        id={ownerId}
        kind="workspace"
        line={
          <span className="flex items-center gap-2">
            <span className="shrink-0">
              {workspaceFileCount(workspace.fileCount)}
            </span>
            {tags && (
              <span className="truncate opacity-90" title={tags}>
                ·  {tags}
              </span>
            )}
            <span className="ml-auto shrink-0" title={access.label}>
              <Icon aria-hidden className="size-4" name={access.icon} />
              <span className="sr-only">{access.label}</span>
            </span>
          </span>
        }
        name={workspace.name}
      />
    </div>
  );
}
