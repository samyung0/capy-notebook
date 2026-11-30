import type { QueryClient } from '@tanstack/react-query';
import { fileLinksQuery, materialWithBodyQuery } from '@/api/hooks';
import type { SourceFile } from '@/api/types';
import { parseMaterialDocument } from '@/features/materials/document';
import type { ExportFormat } from '@/features/notes/export/render';
import { trackDownload } from '@/features/workspace/sourceTransfers';
import { isSourceText, officeFormatOf } from './fileUtils';
import { readSourceBytes } from './sourceOpen';

/** Note export (Markdown and DOCX, with its parsers) loads with the first
 * download, not with the pages showing an item menu (Q908). */
const documentAdapters = () => import('@/features/notes/documentAdapters');

/** Download from an item menu (Epo 2026-10-27): a file's stored bytes under
 * its own name, shown as Preparing download until it saves. An Office or text
 * file reads them through the shared source download: its link, with this
 * device's copy used when it has one (the copy an Office view also keeps). */
export function downloadFile(
  file: Pick<SourceFile, 'id' | 'kind' | 'name' | 'workspaceId'>,
  queryClient: QueryClient
) {
  return trackDownload(
    { kind: file.kind, name: file.name, workspaceId: file.workspaceId || null },
    async () => {
      const [blob, { downloadEditorFile }] = await Promise.all([
        fileBlob(file, queryClient),
        documentAdapters(),
      ]);
      downloadEditorFile(blob, file.name);
    }
  );
}

async function fileBlob(
  file: Pick<SourceFile, 'id' | 'kind' | 'name'>,
  queryClient: QueryClient
): Promise<Blob> {
  if (officeFormatOf(file) || isSourceText(file))
    return new Blob([await readSourceBytes(file.id)]);
  const { url } = await queryClient.fetchQuery(fileLinksQuery(file.id));
  const response = await fetch(url);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.blob();
}

/** A note as Markdown or DOCX from its stored document, with no editor
 * open, named after its title. */
export function downloadNote(
  note: { id: string; title: string; workspaceId: string | null },
  format: ExportFormat,
  queryClient: QueryClient
) {
  const noteUrl = note.workspaceId
    ? new URL(`/workspaces/${note.workspaceId}`, location.origin)
    : new URL(`/materials/${note.id}`, location.origin);
  if (note.workspaceId) noteUrl.searchParams.set('material', note.id);
  return trackDownload(
    {
      kind: format === 'docx' ? 'doc' : 'md',
      name: note.title,
      workspaceId: note.workspaceId,
    },
    async () => {
      const [material, { downloadEditorFile, exportNoteValue }] =
        await Promise.all([
          queryClient.fetchQuery(materialWithBodyQuery(note.id)),
          documentAdapters(),
        ]);
      const value =
        parseMaterialDocument(material.content)?.value ??
        material.content.value;
      const result = await exportNoteValue(value, noteUrl, queryClient, format);
      downloadEditorFile(result.blob, `${note.title}.${result.extension}`);
    }
  );
}
