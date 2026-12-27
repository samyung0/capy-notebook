import { useState } from 'react';
import {
  type SubmissionOf,
  useSourceUploadPolicy,
  useUploadSource,
} from '@/api/hooks';
import {
  SUBMISSION_BYTES_MAX,
  SUBMISSION_FILE_MAX,
  SUBMISSION_FILES_MAX,
} from '@/api/limits.generated';
import type { FileKind, PaperFile } from '@/api/types';
import { userToast } from '@/components/ui/userToast';
import { formatFileSize } from '@/features/files/fileUtils';
import { paperPagesPdf } from '@/features/files/pagesPdf';
import { PdfPageError, TooManyPdfPagesError } from '@/features/files/pdfPages';
import {
  localSourceAnalysisInput,
  SourceAnalysisError,
  type SourceAnalysisInput,
  SourceAnalysisQueue,
} from '@/features/workspace/sourceAnalysis';
import { compressSource } from '@/features/workspace/sourceCompress';
import {
  getFileKind,
  sourceCompression,
} from '@/features/workspace/sourceUpload';
import { m } from '@/i18n';
import { CopyError } from '@/lib/copyError';
import { errorCopy } from '@/lib/errors';

/** The read's page cap (`PAPER_MAX_PAGES` in pipeline/retrieval/paper.py,
 * Epo's 15, held): checked as files are picked so the member hears it then,
 * not as every part's Grade Error once marked (finding 7). */
export const PAPER_MAX_PAGES = 15;

/** Why a picked file is refused before it uploads: a password-protected or
 * damaged document, as the normal upload's browser analysis finds it (Q726 A);
 * null when it may go. Other failures leave it to the upload. */
async function pickRefusal(
  queue: SourceAnalysisQueue,
  input: SourceAnalysisInput | null
) {
  if (!input) return null;
  try {
    await queue.enqueue({ id: input.key, input }).promise;
    return null;
  } catch (error) {
    if (!(error instanceof SourceAnalysisError)) return null;
    if (error.code === 'password_protected')
      return m.assignment_paper_password();
    if (error.code === 'unreadable') return m.assignment_paper_damaged();
    return null;
  }
}

/** A picked file on its way. Its one bar runs from preparing it (a photo
 * compressed, a PDF's pages drawn) to its last byte sent. */
export interface SubmissionUpload {
  id: string;
  kind: FileKind;
  name: string;
  pct: number;
  stage: 'waiting' | 'preparing' | 'uploading';
}

/** Where preparing ends on the bar of a file that has any: sending its
 * megabytes is the longer part on most connections. */
const PREPARED_PCT = 30;

/** What a PDF whose pages could not be drawn says. */
function undrawnCopy(error: unknown) {
  if (error instanceof TooManyPdfPagesError)
    return m.assignment_paper_too_many_pages({
      max: PAPER_MAX_PAGES,
      pages: error.count,
    });
  const file = error instanceof PdfPageError ? error.file : undefined;
  if (file === 'password') return m.assignment_paper_password();
  if (file === 'damaged') return m.assignment_paper_damaged();
  return m.assignment_paper_undrawn();
}

/** Adds picked files to a paper or a hand-in, each through the normal upload
 * with the attempt or assignment named, as one quiet batch. A password-protected
 * or damaged document is refused as it is picked, the others still going. A
 * photo or an Office file's pictures are compressed first, as any upload's are
 * (`sourceTransfers`), so a phone's camera fits the image caps. With `read`, a
 * paper marking reads, a PDF goes as pictures of its pages, drawn here
 * (`paperPagesPdf`); one marked by hand keeps its text. The bounds are
 * the same on every plan (Epo 2026-11-25): at most SUBMISSION_FILES_MAX files,
 * each within SUBMISSION_FILE_MAX after compression and all within
 * SUBMISSION_BYTES_MAX, which the server checks again. The page holds the
 * returned state: Submit waits while a file uploads. */
export function useAddSubmissionFiles(of: SubmissionOf, read: boolean) {
  const { data: policy } = useSourceUploadPolicy(undefined, {
    errorBoundary: false,
  });
  const { mutateAsync: upload } = useUploadSource(null);
  const [uploading, setUploading] = useState<SubmissionUpload[]>([]);
  // A whole percent at a time: the page around it renders again on each.
  const show = (id: string, stage: SubmissionUpload['stage'], share: number) =>
    setUploading((prev) => {
      const pct = Math.round(share);
      const was = prev.find((upload) => upload.id === id);
      if (!was || (was.pct === pct && was.stage === stage)) return prev;
      return prev.map((upload) =>
        upload.id === id ? { ...upload, pct, stage } : upload
      );
    });
  const add = async (
    list: FileList | readonly File[] | null,
    /** The files the paper or hand-in holds already. */
    held: readonly PaperFile[],
    {
      fits,
      onStored,
    }: {
      /** Asked once the files show as on their way: none goes when false. */
      fits?: () => Promise<boolean>;
      onStored?: (picked: File, fileId: string) => void;
    } = {}
  ) => {
    if (!list?.length || !policy) return;
    const picked = [...list];
    if (held.length + uploading.length + picked.length > SUBMISSION_FILES_MAX) {
      userToast({
        title: m.assignment_files_too_many({ max: SUBMISSION_FILES_MAX }),
        variant: 'error',
      });
      return;
    }
    let bytes = held.reduce((n, f) => n + f.sizeBytes, 0);
    const maxBytes = Math.min(policy.maxBytes, SUBMISSION_FILE_MAX);
    const rows = picked.map((file) => ({
      file,
      id: crypto.randomUUID(),
      kind: getFileKind(file.name, policy),
    }));
    setUploading((prev) => [
      ...prev,
      ...rows.map(({ file, id, kind }) => ({
        id,
        kind,
        name: file.name,
        pct: 0,
        stage: 'waiting' as const,
      })),
    ]);
    const done = (id: string) =>
      setUploading((prev) => prev.filter((upload) => upload.id !== id));
    if (fits && !(await fits())) {
      for (const { id } of rows) done(id);
      return;
    }
    const failed = (error: unknown) =>
      userToast({
        title: errorCopy(error, m.assignment_paper_upload_failed()),
        variant: 'error',
      });
    const queue = new SourceAnalysisQueue();
    /** What `row` sends, once it is known to open and fit the limits. */
    const prepare = async ({ file, id, kind }: (typeof rows)[number]) => {
      const progress = (pct: number) =>
        show(id, 'preparing', (pct * PREPARED_PCT) / 100);
      let sent = file;
      if (read && kind === 'pdf') {
        // Drawing its pages opens it too, and says the same of one it can't.
        progress(0);
        sent = await paperPagesPdf(file, PAPER_MAX_PAGES, progress).catch(
          (error: unknown) => {
            throw new CopyError(undrawnCopy(error));
          }
        );
      } else {
        const refusal = await pickRefusal(
          queue,
          localSourceAnalysisInput(file, policy)
        );
        if (refusal) throw new CopyError(refusal);
        const compression = sourceCompression(file.name, kind);
        if (compression) {
          progress(0);
          const compressed = await compressSource(
            {
              compression,
              file,
              imageMaxBytes: policy.imageMaxBytes,
              maxBytes,
            },
            progress,
            new AbortController().signal
          );
          sent = compressed.file;
        }
      }
      if (sent.size > SUBMISSION_FILE_MAX)
        throw new CopyError(
          m.assignment_file_too_large({
            name: file.name,
            size: formatFileSize(SUBMISSION_FILE_MAX),
          })
        );
      if (bytes + sent.size > SUBMISSION_BYTES_MAX)
        throw new CopyError(
          m.assignment_files_too_large({
            size: formatFileSize(SUBMISSION_BYTES_MAX),
          })
        );
      bytes += sent.size;
      return sent;
    };
    // The server tells no one of a submission's batch, so a file refused
    // here still counts in it (MarkPaperBatch).
    const batch = { batchId: crypto.randomUUID(), batchTotal: rows.length };
    const send = async (
      { file, id, kind }: (typeof rows)[number],
      sent: File
    ) => {
      const from = sent === file ? 0 : PREPARED_PCT;
      show(id, 'uploading', from);
      try {
        const stored = await upload({
          ...of,
          ...batch,
          file: sent,
          kind,
          onUploadProgress: (pct) =>
            show(id, 'uploading', from + (pct * (100 - from)) / 100),
          picked: file,
        });
        onStored?.(file, stored.id);
      } catch (error) {
        failed(error);
      } finally {
        done(id);
      }
    };
    // One upload at a time, the next file prepared meanwhile.
    let sending = Promise.resolve();
    for (const row of rows) {
      try {
        const sent = await prepare(row);
        show(row.id, 'waiting', sent === row.file ? 0 : PREPARED_PCT);
        sending = sending.then(() => send(row, sent));
      } catch (error) {
        failed(error);
        done(row.id);
      }
    }
    queue.dispose();
    await sending;
  };
  return { add, ready: !!policy, uploading };
}

export type SubmissionFiles = ReturnType<typeof useAddSubmissionFiles>;
