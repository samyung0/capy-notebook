import type { SourceFile, WorkspaceSummary } from '@/api/types';
import { contentFor } from '@/features/workspace/workspaceContent';
import { workspaceMaterialRefs } from './assignments';
import { files, materials, topics, user, workspaces } from './db';
import { errorMaterials } from './errorMaterials';

// MSW has no storage keys. Use the file's fixture index for the preview reference.
const mockThumbnailRef = (file: SourceFile) =>
  files.indexOf(file).toString(16).padStart(32, '0');
export function mockThumbnail(id: string, ref: string) {
  const file = files[Number.parseInt(ref, 16)];
  if (!file || file.workspaceId !== id || file.hidden || file.trash) return;
  if (
    workspaces.some((entry) => entry.id === id && entry.privacy !== 'private')
  )
    return file.thumbnailUrl;
}

/** Server-side mock for the summary renderer, which runs before browser MSW. */
export function mockWorkspaceSummary(id: string): WorkspaceSummary | undefined {
  const workspace = workspaces.find((entry) => entry.id === id);
  if (!workspace || workspace.privacy === 'private') return;
  const sources = files.filter(
    (file) => file.workspaceId === id && !file.hidden && !file.trash
  );
  const excluded = new Set([
    ...errorMaterials.map((item) => item.id),
    ...materials.filter((item) => item.trash).map((item) => item.id),
  ]);
  const refs = workspaceMaterialRefs(id, 'member').filter(
    (item) => !excluded.has(item.id) && !item.hidden
  );
  const projectFile = (file: SourceFile) => ({
    addedAt: file.addedAt,
    name: file.name,
    sizeBytes: file.sizeBytes,
    thumbnail: file.thumbnailUrl ? mockThumbnailRef(file) : undefined,
  });
  const projectTopic = (topicId: string | null): WorkspaceSummary['files'] => {
    const entries: WorkspaceSummary['files'] = [];
    for (const item of contentFor(sources, refs, topicId)) {
      if (item.type === 'file') {
        entries.push(projectFile(item.data));
        continue;
      }
      const { kind, title, sizeBytes, createdAt } = item.data;
      if (kind === 'note' || kind === 'diagram' || kind === 'mindmap')
        entries.push({
          addedAt: createdAt,
          materialKind: kind,
          name: title,
          sizeBytes,
        });
    }
    return entries;
  };
  return {
    author: user.name,
    authorAvatarUrl: user.avatarUrl,
    cover: workspace.cover,
    description: workspace.description,
    files: projectTopic(null),
    iconId: workspace.iconId,
    iconImageUrl: workspace.iconImageUrl,
    materials: refs.flatMap(({ kind, title }) =>
      kind === 'quiz' || kind === 'flashcards' ? [{ kind, title }] : []
    ),
    name: workspace.name,
    privacy: workspace.privacy,
    tags: workspace.tags.map((tag) => tag.value),
    topics: topics
      .filter((topic) => topic.workspaceId === id)
      .sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
      .map((topic) => ({
        files: projectTopic(topic.id),
        name: topic.name,
      })),
  };
}
