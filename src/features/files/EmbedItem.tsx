import { linkOptions } from '@tanstack/react-router';
import { memo } from 'react';
import type { EditorAssetItem } from '@/api/types';
import { ItemCard } from '@/components/app/ItemCard';
import type { ListView } from '@/components/app/ListToolbar';
import { Menu } from '@/components/ui/Menu';
import { relativeTime } from '@/features/materials/MaterialListCard';
import { m } from '@/i18n';
import { fileKindLabel } from './fileKindLabel';
import { formatFileSize } from './fileUtils';

/** An image or audio clip the caller pays for (M16) in the Files page's list,
 * named by its block (note, quiz or set), or as a question bank's when its
 * question sits in one (Epo 2026-11-14, nothing to open), as its film is (Epo
 * 2026-12-23), and drawn as the image's or film's thumbnail, else its kind's
 * icon. A cover image (Epo 2026-12-05) is named by
 * its item ("Cover of …": workspace, bank, quiz or set) and drawn as the
 * image icon. One whose block, workspace or bank the caller can open opens
 * it.
 * Any can be deleted for good (Q273), since nothing restores it, and its note
 * then shows it as removed. */
export const EmbedItem = memo(function EmbedItem({
  item,
  onDelete,
  pickKey,
  selected,
  view,
  workspaceIconSrc,
}: {
  item: EditorAssetItem;
  onDelete: (item: EditorAssetItem) => void;
  pickKey: string;
  selected: boolean;
  view: ListView;
  workspaceIconSrc?: string;
}) {
  const kind = item.purpose === 'cover' ? 'image' : item.purpose;
  // A cover image's item; a quiz's or set's is its material.
  const cover = item.coverOf;
  const open = !item.lostAccess && item.materialId;
  const workspaceCover =
    cover === 'workspace' && !item.lostAccess && item.workspaceId;
  const bankCover = cover === 'bank' && !item.lostAccess && item.bankId;
  return (
    <ItemCard
      actions={
        <Menu
          items={[
            {
              danger: true,
              icon: 'trash',
              label: m.trash_delete_forever(),
              onClick: () => onDelete(item),
            },
          ]}
        />
      }
      details={`${fileKindLabel(kind)} · ${formatFileSize(item.sizeBytes)}`}
      icon={kind === 'film' ? 'video' : kind}
      link={
        open
          ? // A canvas has no page of its own: its image opens its workspace's
            // Canvas tab, or the Canvas page for one of the person's own.
            item.materialKind === 'canvas'
            ? item.workspaceId
              ? linkOptions({
                  params: { workspaceId: item.workspaceId },
                  search: { view: 'canvas' },
                  to: '/workspaces/$workspaceId',
                })
              : linkOptions({ search: { c: open }, to: '/canvas' })
            : linkOptions({
                params: { materialId: open },
                to: '/materials/$materialId',
              })
          : workspaceCover
            ? linkOptions({
                params: { workspaceId: workspaceCover },
                to: '/workspaces/$workspaceId',
              })
            : bankCover
              ? linkOptions({
                  params: { bankId: bankCover },
                  to: '/question-banks/$bankId',
                })
              : undefined
      }
      meta={relativeTime(item.createdAt)}
      pickKey={pickKey}
      selected={selected}
      thumbnail={{ fileKind: kind, thumbnailUrl: item.thumbnailUrl }}
      title={
        cover
          ? m.files_cover_of({
              name:
                item.materialTitle ||
                {
                  // A default bank has no name of its own: its owner's (the
                  // payer's) My bank.
                  bank: m.bank_my_bank(),
                  flashcards: m.files_note_unavailable(),
                  quiz: m.files_note_unavailable(),
                  workspace: m.files_workspace_unavailable(),
                }[cover],
            })
          : item.bank
            ? item.lostAccess
              ? m.files_note_unavailable()
              : m.question_ui_question_bank()
            : item.materialTitle || m.files_note_unavailable()
      }
      view={view}
      workspace={item.workspaceName}
      workspaceIconSrc={workspaceIconSrc}
      workspaceLost={item.lostAccess}
    />
  );
});
