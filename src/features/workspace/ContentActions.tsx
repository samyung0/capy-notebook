import {
  type QueryClient,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { type ReactNode, useState } from 'react';
import { isApiError } from '@/api/client';
import {
  updateFileBodyNameMax,
  updateMaterialBodyTitleMax,
} from '@/api/gen/validatorLimits';
import {
  filmQuizzesQuery,
  useDeleteFile,
  useDeleteMaterial,
  useMoveFile,
  useMoveMaterial,
  useUpdateFile,
  useUpdateMaterial,
} from '@/api/hooks';
import type { SourceFile, Topic, UserColor } from '@/api/types';
import { TrashConfirmDialog } from '@/components/app/TrashConfirmDialog';
import { SimpleDialog } from '@/components/ui/Dialog';
import { HoverActions } from '@/components/ui/HoverActions';
import { Menu, type MenuItem, type MenuProps } from '@/components/ui/Menu';
import { NameFormDialog } from '@/components/ui/NameFormDialog';
import { PropertyList, PropertyRow } from '@/components/ui/PropertyList';
import { userToast } from '@/components/ui/userToast';
import { downloadFile, downloadNote } from '@/features/files/downloadItem';
import { fileIsTranscribing, formatFileSize } from '@/features/files/fileUtils';
import { filmWarning } from '@/features/films/filmWarning';
import { MaterialSettings } from '@/features/materials/MaterialSettings';
import { MoveToTopicDialog } from '@/features/workspace/MoveToTopicDialog';
import { m } from '@/i18n';
import { errorCopy } from '@/lib/errors';
import { CloneItemDialog } from './CloneItemDialog';
import type { ContentActionTarget } from './contentActionTarget';
import { useToggleHidden } from './hiddenFromMembers';
import { MoveFileDialog } from './MoveFileDialog';

/** Why the server refused to trash a file, as the trash dialog shows it. */
export function trashErrorMessage(error: unknown): string {
  return isApiError(error) && error.code === 'audio_transcribing'
    ? m.trash_audio_transcribing()
    : errorCopy(error, m.source_try_again());
}

/** Download (Epo 2026-10-27, 2026-11-30): a file's own bytes; a note as
 * Markdown or Word; quizzes and flashcard sets get none for now. */
export function downloadMenuItems(
  content: Pick<ContentActionTarget, 'id' | 'kind' | 'name' | 'type'>,
  workspaceId: string | null,
  queryClient: QueryClient
): MenuItem[] {
  if (content.type === 'file')
    return [
      {
        icon: 'download',
        label: m.action_download(),
        onClick: () =>
          void downloadFile(
            {
              id: content.id,
              kind: content.kind as SourceFile['kind'],
              name: content.name,
              workspaceId: workspaceId ?? '',
            },
            queryClient
          ),
      },
    ];
  if (content.kind !== 'note') return [];
  return (['markdown', 'docx'] as const).map((format) => ({
    icon: 'download' as const,
    label:
      format === 'docx'
        ? m.action_download_docx()
        : m.action_download_markdown(),
    onClick: () =>
      void downloadNote(
        { id: content.id, title: content.name, workspaceId },
        format,
        queryClient
      ),
  }));
}

export function ContentActions({
  showMove = true,
  canClone = false,
  canMoveTo = false,
  topics,
  color,
  confirmInMenu = false,
  content,
  deletedDownloads,
  display,
  hoverClassName,
  leadingItems = [],
  beforeDeleteItems = [],
  menuAlign,
  menuTrigger,
  hoverIconContainerClassName,
  onDeleted,
  onMove,
  onMoved,
  onShare,
  propertiesClassName,
  propertyLabelClassName,
  renameFieldLabel,
  renameTitle,
  readOnly = false,
  canRename = true,
  workspaceId,
}: {
  /** Offers the topic-only Move (a file with `canMoveTo` gets Move to…). */
  showMove?: boolean;
  /** Offers Clone, also to a read-only viewer who may copy (workspace.canClone). */
  canClone?: boolean;
  /** Offers Move to… for a file: into another workspace or topic. The
   * server lets the source workspace's owner or the file's payer move it
   * (a standalone file: its owner). */
  canMoveTo?: boolean;
  topics: Topic[];
  color?: UserColor;
  /** Delete asks again in the menu itself (a second click trashes) instead
   * of opening the confirmation dialog. */
  confirmInMenu?: boolean;
  content?: ContentActionTarget;
  /** Deleted while open (Q39, Epo 2026-11-20): the item's own entries go but
   * Properties, from its last read, and these downloads, made from what the
   * page shows; nothing asks the server it is gone from. */
  deletedDownloads?: MenuItem[];
  display: 'hover' | 'menu';
  hoverClassName?: string;
  leadingItems?: MenuItem[];
  /** After Properties, before Delete, e.g. the open item's Workspace settings. */
  beforeDeleteItems?: MenuItem[];
  menuAlign?: MenuProps['align'];
  menuTrigger?: ReactNode;
  hoverIconContainerClassName?: string;
  onDeleted?: () => void;
  onMove?: (topicId: string | null) => void;
  /** After Move to… put the file into another workspace. */
  onMoved?: (file: SourceFile) => void;
  /** Offers Share after Rename; the caller owns the dialog. */
  onShare?: () => void;
  propertiesClassName?: string;
  propertyLabelClassName?: string;
  readOnly?: boolean;
  /** Rename aside from readOnly: a payer who may trash a file it can no
   * longer edit (FileRights). */
  canRename?: boolean;
  renameFieldLabel?: string;
  renameTitle?: string;
  workspaceId: string;
}) {
  const { mutateAsync: updateFile } = useUpdateFile(workspaceId);
  const { mutate: moveFile } = useMoveFile(workspaceId);
  const { isPending: deletingFile, mutateAsync: deleteFile } = useDeleteFile(
    workspaceId,
    { errorToast: false }
  );
  const { mutateAsync: updateMaterial } = useUpdateMaterial(workspaceId);
  const { mutate: moveMaterial } = useMoveMaterial(workspaceId);
  const { mutate: deleteMaterial } = useDeleteMaterial(workspaceId);
  const {
    dialog: shareDialog,
    hiddenOf,
    toggle: toggleHidden,
  } = useToggleHidden(workspaceId);
  const hidden = content ? hiddenOf(content) : false;

  const [renameOpen, setRenameOpen] = useState(false);
  const [propertiesOpen, setPropertiesOpen] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [moveOpen, setMoveOpen] = useState(false);
  const [cloneOpen, setCloneOpen] = useState(false);
  const [moveToOpen, setMoveToOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const hasSettings =
    content?.type === 'material' &&
    (content.kind === 'quiz' || content.kind === 'flashcards');
  const moveTo = canMoveTo && content?.type === 'file';
  const queryClient = useQueryClient();
  // Deleting a film first asks which published graded quizzes show it (Epo
  // 2026-12-23, "Warn before deleting").
  const film =
    content?.type === 'file' && content.kind === 'film' && !!workspaceId;
  const shownIn = filmQuizzesQuery(content ? [content.id] : []);
  const { data: quizTitles, error: quizzesError } = useQuery({
    ...shownIn,
    enabled: film && confirmOpen,
  });
  // Deleted, it keeps only what needs no server: Properties and the page's
  // own downloads.
  const deleted = !!deletedDownloads;
  const changes = !(readOnly || deleted);
  const downloads =
    deletedDownloads ??
    (content
      ? downloadMenuItems(content, workspaceId || null, queryClient)
      : []);

  // One order on every item menu (cards, rows, the open item's header):
  // open or view, Settings or Rename, Share, Move, Shared with members,
  // Clone, Download, Properties, Delete.
  const items: MenuItem[] = [
    ...leadingItems,
    ...(changes && canRename && content && !hasSettings
      ? [
          {
            icon: 'pencil' as const,
            label: m.action_rename(),
            onClick: () => setRenameOpen(true),
          },
        ]
      : []),
    ...(changes && canRename && hasSettings
      ? [
          {
            icon: 'settings' as const,
            label: m.profile_menu_settings(),
            onClick: () => setSettingsOpen(true),
          },
        ]
      : []),
    ...(onShare
      ? [{ icon: 'link' as const, label: m.action_share(), onClick: onShare }]
      : []),
    ...(changes && content && (moveTo || showMove)
      ? [
          moveTo
            ? {
                icon: 'files' as const,
                label: m.action_move_to(),
                onClick: () => setMoveToOpen(true),
              }
            : {
                icon: 'files' as const,
                label: m.content_move_file(),
                onClick: () => setMoveOpen(true),
              },
        ]
      : []),
    // Shared with members (Epo 2026-11-03; a switch since mock A, Epo
    // 2026-11-18): a workspace item's owners and editors only; a standalone
    // item has no members. Off hides the item at once, the menu left open on
    // the switch; on closes the menu and asks first.
    ...(changes && content && workspaceId
      ? [
          {
            checked: !hidden,
            closeOnSelect: hidden,
            icon: 'members' as const,
            label: m.content_shared_with_members(),
            onClick: () => toggleHidden(content, !hidden),
            switch: true,
          },
        ]
      : []),
    ...(canClone && content && !deleted
      ? [
          {
            icon: 'clone' as const,
            label: m.action_clone_to(),
            onClick: () => setCloneOpen(true),
          },
        ]
      : []),
    ...downloads,
    ...(content && (changes || deleted)
      ? [
          {
            icon: 'help' as const,
            label: m.content_properties(),
            onClick: () => setPropertiesOpen(true),
          },
        ]
      : []),
    ...beforeDeleteItems,
    ...(changes && content
      ? [
          {
            danger: true,
            icon: 'trash' as const,
            label: m.action_delete(),
            separated: true,
            ...(confirmInMenu
              ? {
                  confirmLabel: m.action_confirm_delete(),
                  onClick: () => void (film ? deleteFilm() : deleteContent()),
                }
              : {
                  onClick: () => {
                    setDeleteError(null);
                    setConfirmOpen(true);
                  },
                }),
            // The server refuses until the transcription's job ends.
            ...(content.type === 'file' && fileIsTranscribing(content)
              ? {
                  description: m.trash_audio_transcribing_hint(),
                  disabled: true,
                }
              : {}),
          },
        ]
      : []),
  ];

  const saveName = async (nextName: string) => {
    if (!content) return;
    if (content.type === 'file') {
      await updateFile({ id: content.id, name: nextName });
    } else {
      await updateMaterial({
        id: content.id,
        patch: { title: nextName },
      });
    }
  };

  const selectTopic = (topicId: string | null) => {
    if (!content) return;
    if (onMove) {
      onMove(topicId);
    } else if (content.type === 'file') {
      moveFile({ id: content.id, topicId });
    } else {
      moveMaterial({ id: content.id, topicId });
    }
  };

  // The menu's second click deletes a film no graded quiz shows; for another
  // the dialog opens with its warning.
  const deleteFilm = async () => {
    try {
      const titles = await queryClient.fetchQuery(shownIn);
      if (titles.length === 0) return await deleteContent();
      setDeleteError(null);
      setConfirmOpen(true);
    } catch (error) {
      userToast({ title: trashErrorMessage(error), variant: 'error' });
    }
  };

  const deleteContent = async () => {
    if (!content) {
      setConfirmOpen(false);
      return;
    }
    if (content.type === 'file') {
      try {
        await deleteFile(content.id);
      } catch (error) {
        if (confirmInMenu && !confirmOpen) {
          userToast({ title: trashErrorMessage(error), variant: 'error' });
        } else {
          setDeleteError(trashErrorMessage(error));
        }
        return;
      }
    } else {
      deleteMaterial(content.id);
    }
    setConfirmOpen(false);
    onDeleted?.();
  };

  return (
    <>
      {items.length > 0 && display === 'hover' && (
        <HoverActions
          className={hoverClassName}
          iconContainerClassName={hoverIconContainerClassName}
          items={items}
        />
      )}
      {display === 'menu' && (
        <Menu align={menuAlign} items={items} trigger={menuTrigger} />
      )}

      {content && (
        <>
          {cloneOpen && (
            <CloneItemDialog
              item={
                content.type === 'file'
                  ? {
                      id: content.id,
                      name: content.name,
                      type: 'file',
                      workspaceId,
                    }
                  : {
                      id: content.id,
                      kind: content.kind,
                      name: content.name,
                      type: 'material',
                      workspaceId,
                    }
              }
              onClose={() => setCloneOpen(false)}
            />
          )}
          {moveToOpen && (
            <MoveFileDialog
              file={{
                film,
                id: content.id,
                name: content.name,
                topicId: content.topicId,
                workspaceId,
              }}
              onClose={() => setMoveToOpen(false)}
              onMoved={onMoved}
            />
          )}
          {settingsOpen && hasSettings && (
            <MaterialSettings
              id={content.id}
              onClose={() => setSettingsOpen(false)}
            />
          )}
          {renameOpen && (
            <NameFormDialog
              defaultName={content.name}
              fieldLabel={renameFieldLabel}
              maxLength={
                content.type === 'file'
                  ? updateFileBodyNameMax
                  : updateMaterialBodyTitleMax
              }
              onClose={() => setRenameOpen(false)}
              onSubmit={saveName}
              open
              title={renameTitle ?? m.action_rename()}
            />
          )}

          <ContentPropertiesDialog
            className={propertiesClassName}
            content={content}
            labelClassName={propertyLabelClassName}
            onClose={() => setPropertiesOpen(false)}
            open={propertiesOpen}
          />

          {shareDialog}

          {(!confirmInMenu || film) && (
            <TrashConfirmDialog
              disabled={film && quizTitles === undefined}
              error={
                deleteError ??
                (quizzesError ? trashErrorMessage(quizzesError) : null)
              }
              isSubmitting={deletingFile}
              name={content.name}
              onClose={() => {
                if (!deletingFile) setConfirmOpen(false);
              }}
              onConfirm={() => void deleteContent()}
              open={confirmOpen}
              warning={filmWarning(quizTitles)}
            />
          )}

          <MoveToTopicDialog
            color={color}
            currentTopicId={content.topicId}
            onClose={() => setMoveOpen(false)}
            onSelect={selectTopic}
            open={moveOpen}
            topics={topics}
          />
        </>
      )}
    </>
  );
}

/** An item's properties: a file's size, status and upload time; a material's
 * size, structure and creation time, each row only where the item has it. */
export function ContentPropertiesDialog({
  className = 'text-sm',
  content,
  labelClassName = 'text-fg-muted',
  onClose,
  open,
}: {
  className?: string;
  content: ContentActionTarget;
  labelClassName?: string;
  onClose: () => void;
  open: boolean;
}) {
  const file = content.type === 'file';
  return (
    <SimpleDialog
      onClose={onClose}
      open={open}
      title={m.content_properties_title({
        kind: file ? m.common_file() : m.common_material(),
      })}
    >
      <PropertyList className={className}>
        <PropertyRow
          label={m.common_name()}
          labelClassName={labelClassName}
          value={content.name}
        />
        <PropertyRow
          label={m.common_type()}
          labelClassName={labelClassName}
          value={content.kind.toUpperCase()}
        />
        {content.sizeBytes !== undefined && (
          <PropertyRow
            label={m.common_size()}
            labelClassName={labelClassName}
            value={formatFileSize(content.sizeBytes)}
          />
        )}
        {file && (
          <PropertyRow
            label={m.common_status()}
            labelClassName={labelClassName}
            value={content.status ?? 'ready'}
          />
        )}
        {content.nodeCount !== undefined && (
          <PropertyRow
            label={m.content_nodes()}
            labelClassName={labelClassName}
            value={String(content.nodeCount)}
          />
        )}
        {content.maxDepth !== undefined && (
          <PropertyRow
            label={m.content_max_depth()}
            labelClassName={labelClassName}
            value={String(content.maxDepth)}
          />
        )}
        <PropertyRow
          label={file ? m.common_added() : m.common_created()}
          labelClassName={labelClassName}
          value={new Date(content.createdAt).toLocaleString()}
        />
      </PropertyList>
    </SimpleDialog>
  );
}
