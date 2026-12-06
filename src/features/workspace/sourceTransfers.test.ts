import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '@/api/client';
import { uploadDirect } from '@/api/directUpload';
import type { SourceFile } from '@/api/types';
import { m } from '@/i18n';
import { CopyError } from '@/lib/copyError';
import {
  type LocalTransferRequest,
  type RemoteTransferRequest,
  removeSourceTransfer,
  resetSourceTransfers,
  type SourceTransfer,
  startSourceTransfer,
  useSourceTransfers,
} from './sourceTransfers';
import { SOURCE_UPLOAD_CONCURRENCY } from './sourceUpload';
import { transferStatus } from './transferStatus';

const removedPath = /^\/workspaces\/ws_1\/sources\/batches\/.+\/removed$/;

const { del, get, post } = vi.hoisted(() => ({
  del: vi.fn(),
  get: vi.fn(),
  post: vi.fn(),
}));
vi.mock('@/api/client', async (load) => {
  const client = await load<typeof import('@/api/client')>();
  return { ...client, api: { ...client.api, del, get, post } };
});
vi.mock('@/api/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/api/auth')>()),
  USE_MSW: true,
}));
const userToast = vi.hoisted(() => vi.fn());
vi.mock('@/components/ui/userToast', () => ({ userToast }));
const compressSource = vi.hoisted(() => vi.fn());
vi.mock('./sourceCompress', () => ({ compressSource }));

/** The caps the browser compresses to and checks before sending. */
const limits = { imageMaxBytes: 2 << 20, maxBytes: 10 << 20 };

// Store-only PDFs skip ingest, so the runner does not wait on the files cache.
const request = (name: string): LocalTransferRequest => ({
  estimatedCreditMicros: 0,
  file: new File(['x'], name),
  hidden: false,
  key: name,
  kind: 'pdf',
  name,
  parseMode: 'none',
  topicId: null,
  topicName: null,
});

const remote = (name: string): RemoteTransferRequest => ({
  fileId: `drive_${name}`,
  hidden: false,
  key: name,
  kind: 'pdf',
  name,
  parseMode: 'none',
  provider: 'google',
  topicId: null,
  topicName: null,
});

afterEach(() => {
  resetSourceTransfers();
  userToast.mockReset();
  vi.resetAllMocks();
});

/** An upload that runs until its signal aborts. */
const runUntilAborted = ({ signal }: { signal: AbortSignal }) =>
  new Promise<SourceFile>((_, reject) =>
    signal.addEventListener('abort', () => reject(signal.reason))
  );

describe('source transfers', () => {
  it('sends Who can see it with each upload, so the file starts hidden', async () => {
    const uploadSource = vi.fn(async ({ file }: { file: File }) => ({
      id: `f_${file.name}`,
    }));
    startSourceTransfer({
      importSources: vi.fn(),
      limits,
      local: [
        { ...request('answers.pdf'), hidden: true },
        request('notes.pdf'),
      ],
      uploadSource: uploadSource as never,
      workspaceId: 'ws_1',
    });
    await vi.waitFor(() =>
      expect(useSourceTransfers.getState().unsent).toBe(0)
    );
    expect(
      uploadSource.mock.calls.map(([v]) => [
        v.file.name,
        (v as { hidden?: boolean }).hidden,
      ])
    ).toEqual([
      ['answers.pdf', true],
      ['notes.pdf', false],
    ]);
  });

  it('sends every file after one fails and merges failures into one toast', async () => {
    const uploadSource = vi.fn(
      ({ file }: { batchId: string; batchTotal: number; file: File }) => {
        if (file.name === 'full.pdf') {
          return Promise.reject(
            // The uploader pays, so the refusal carries its own numbers.
            new ApiError(413, 'Payload Too Large', '', {
              code: 'storage_quota_exceeded',
              ownerUserId: 'u_me',
            })
          );
        }
        if (file.name === 'broken.pdf') {
          return Promise.reject(new Error('network'));
        }
        return Promise.resolve({ id: `f_${file.name}` } as SourceFile);
      }
    );

    startSourceTransfer({
      importSources: vi.fn(),
      limits,
      local: ['a.pdf', 'full.pdf', 'broken.pdf', 'b.pdf'].map(request),
      uploadSource: uploadSource as never,
      workspaceId: 'ws_1',
    });
    await vi.waitFor(() =>
      expect(useSourceTransfers.getState().unsent).toBe(0)
    );

    expect(uploadSource).toHaveBeenCalledTimes(4);
    // The whole submission is one notification batch.
    const batches = new Set(
      uploadSource.mock.calls.map(([v]) => `${v.batchId}/${v.batchTotal}`)
    );
    expect(batches.size).toBe(1);
    expect([...batches][0].endsWith('/4')).toBe(true);
    expect(
      useSourceTransfers
        .getState()
        .transfers.map(({ name, stage }) => [name, stage])
    ).toEqual([
      ['a.pdf', 'added'],
      ['full.pdf', 'failed'],
      ['broken.pdf', 'failed'],
      ['b.pdf', 'added'],
    ]);
    const ids = new Set(userToast.mock.calls.map(([toast]) => toast.id));
    expect(ids.size).toBe(1);
    expect(userToast.mock.lastCall?.[0]).toMatchObject({
      description: [
        m.source_import_file_error({
          name: 'full.pdf',
          reason: m.error_quota_title(),
        }),
        m.source_import_file_error({
          name: 'broken.pdf',
          reason: m.error_generic_title(),
        }),
      ].join('\n'),
      title: m.source_transfer_failed_many({ count: 2 }),
    });
  });
});

describe('compressing before the upload', () => {
  const office = (name: string, size: number): LocalTransferRequest => ({
    ...request(name),
    file: new File([new Uint8Array(size)], name),
    kind: 'doc',
  });

  // Office pictures are compressed and EMF/WMF pictures removed before the
  // upload, the per-file cap applies to the compressed file, and the toast
  // names how many pictures went (Epo 2026-10-24).
  it('uploads the compressed file, checks its cap, and tells how many pictures were removed', async () => {
    compressSource.mockImplementation(
      async ({ file }: { file: File }, onProgress: (value: number) => void) => {
        onProgress(50);
        return file.name === 'huge.docx'
          ? {
              file: new File([new Uint8Array(limits.maxBytes + 1)], file.name),
              removed: 0,
            }
          : { file: new File(['small'], file.name), removed: 3 };
      }
    );
    const uploadSource = vi.fn(async ({ file }: { file: File }) => ({
      id: `f_${file.name}`,
    }));
    startSourceTransfer({
      importSources: vi.fn(),
      limits,
      local: [office('plan.docx', limits.maxBytes + 5), office('huge.docx', 9)],
      uploadSource: uploadSource as never,
      workspaceId: 'ws_1',
    });
    await vi.waitFor(() =>
      expect(useSourceTransfers.getState().unsent).toBe(0)
    );
    expect(compressSource.mock.calls.map(([call]) => call.compression)).toEqual(
      ['office', 'office']
    );
    // The picked file was over the cap; what is sent is the compressed one.
    expect(uploadSource).toHaveBeenCalledTimes(1);
    expect(uploadSource.mock.calls[0][0].file.size).toBe(5);
    expect(
      useSourceTransfers
        .getState()
        .transfers.map(({ error, stage }) => [stage, error])
    ).toEqual([
      ['added', undefined],
      ['failed', m.source_files_too_large({ mb: 10 })],
    ]);
    expect(userToast).toHaveBeenCalledWith({
      description: m.source_pictures_removed_body({ count: 3 }),
      title: m.source_pictures_removed({ name: 'plan.docx' }),
      variant: 'warning',
    });
  });

  it('refuses an image source no decoder reads before anything is sent', async () => {
    compressSource.mockRejectedValue(
      new CopyError(m.source_image_unreadable())
    );
    const uploadSource = vi.fn();
    startSourceTransfer({
      importSources: vi.fn(),
      limits,
      local: [{ ...request('photo.heic'), kind: 'image' }],
      uploadSource,
      workspaceId: 'ws_1',
    });
    await vi.waitFor(() =>
      expect(useSourceTransfers.getState().unsent).toBe(0)
    );
    expect(compressSource.mock.calls[0][0].compression).toBe('image');
    expect(uploadSource).not.toHaveBeenCalled();
    expect(useSourceTransfers.getState().transfers[0]).toMatchObject({
      error: m.source_image_unreadable(),
      stage: 'failed',
    });
  });

  it('tells how many pictures an import removed', async () => {
    const importSources = vi.fn().mockResolvedValue({
      jobs: [{ jobId: 'imp_1', name: 'deck.pptx', uploadId: 'up_1' }],
      rejected: [],
    });
    get.mockResolvedValue({
      fileId: 'f_1',
      jobId: 'imp_1',
      name: 'deck.pptx',
      removedPictures: 2,
      status: 'succeeded',
    });
    startSourceTransfer({
      importSources: importSources as never,
      remote: [remote('deck.pptx')],
      uploadSource: vi.fn(),
      workspaceId: 'ws_1',
    });
    await vi.waitFor(() =>
      expect(userToast).toHaveBeenCalledWith({
        description: m.source_pictures_removed_body({ count: 2 }),
        title: m.source_pictures_removed({ name: 'deck.pptx' }),
        variant: 'warning',
      })
    );
  });
});

// A standalone import (no workspace) polls the unscoped import route and
// lands the file in the Files page's list.
describe('a standalone transfer', () => {
  it('polls the unscoped import status', async () => {
    const importSources = vi.fn().mockResolvedValue({
      jobs: [{ jobId: 'imp_1', name: 'notes.pdf', uploadId: 'up_1' }],
      rejected: [],
    });
    get.mockResolvedValue({
      fileId: 'f_alone',
      jobId: 'imp_1',
      name: 'notes.pdf',
      status: 'succeeded',
    });
    startSourceTransfer({
      importSources: importSources as never,
      remote: [remote('notes.pdf')],
      uploadSource: vi.fn(),
      workspaceId: null,
    });
    await vi.waitFor(() =>
      expect(useSourceTransfers.getState().transfers[0]).toMatchObject({
        fileId: 'f_alone',
        stage: 'added',
        workspaceId: null,
      })
    );
    expect(get.mock.calls[0][0]).toBe('/sources/imports/imp_1');
  });
});

// An upload past the upload rate class waits until it may be sent; one the
// gateway refuses 429 otherwise fails its row without a browser retry
// (security regression: rate-limit audit Q282).
describe('a limited upload', () => {
  it('fails an upload answered 429 without retrying it', async () => {
    const uploadSource = vi.fn(() =>
      Promise.reject(
        new ApiError(429, 'Too Many Requests', '', { retryAfterSeconds: 1 })
      )
    );
    startSourceTransfer({
      importSources: vi.fn(),
      limits,
      local: [request('a.pdf')],
      uploadSource: uploadSource as never,
      workspaceId: 'ws_1',
    });
    // Long enough for a retry after the 1 s to show.
    await vi.waitFor(
      () => expect(useSourceTransfers.getState().unsent).toBe(0),
      { timeout: 5000 }
    );
    expect(uploadSource).toHaveBeenCalledTimes(1);
    expect(useSourceTransfers.getState().transfers[0].stage).toBe('failed');
  });

  // A file added again while its first complete runs: that complete finishes
  // it, and the row says so instead of failing.
  it('shows an upload another complete is finishing as still finishing', async () => {
    startSourceTransfer({
      importSources: vi.fn(),
      limits,
      local: [request('a.pdf')],
      uploadSource: (() =>
        Promise.reject(
          new ApiError(409, 'Conflict', '', { code: 'upload_completing' })
        )) as never,
      workspaceId: 'ws_1',
    });
    await vi.waitFor(() =>
      expect(useSourceTransfers.getState().unsent).toBe(0)
    );
    const [row] = useSourceTransfers.getState().transfers;
    expect(transferStatus(row, undefined)).toMatchObject({
      kind: 'background',
      label: m.source_transfer_upload_finishing(),
    });
    expect(userToast).not.toHaveBeenCalled();
  });
});

describe('removing a row', () => {
  // Each row's remove cancels its upload, and its batch counts it as removed
  // at once (Epo 2026-10-22): one waiting until it may be sent holds nothing
  // on the server, so the browser counts it.
  it('counts a file waiting to be sent as removed', async () => {
    post.mockImplementation((path: string) =>
      path.endsWith('/uploads')
        ? Promise.reject(
            new ApiError(429, 'Too Many Requests', undefined, {
              code: 'upload_wait',
              waitMs: 60_000,
            })
          )
        : Promise.resolve(undefined)
    );
    startSourceTransfer({
      importSources: vi.fn(),
      limits,
      local: [request('waiting.pdf')],
      uploadSource: (({
        onStarted,
        onWaiting,
        signal,
      }: {
        onStarted: () => void;
        onWaiting: (waiting: boolean) => void;
        signal: AbortSignal;
      }) =>
        uploadDirect('/workspaces/ws_1/sources/uploads', {}, new Blob(), {
          onStarted,
          onWaiting,
          signal,
        })) as never,
      workspaceId: 'ws_1',
    });
    await vi.waitFor(() =>
      expect(useSourceTransfers.getState().transfers[0]?.sendWaiting).toBe(true)
    );
    removeSourceTransfer('waiting.pdf');
    await vi.waitFor(() =>
      expect(post).toHaveBeenCalledWith(expect.stringMatching(removedPath), {
        source: 'upload',
        total: 1,
      })
    );
    expect(useSourceTransfers.getState().transfers).toEqual([]);
    expect(del).not.toHaveBeenCalled();
    expect(userToast).not.toHaveBeenCalled();
  });

  it('counts a file removed before it was sent as removed in its batch', async () => {
    post.mockResolvedValue(undefined);
    // Each started upload is held by the server, whose cancel counts it.
    const uploadSource = vi.fn(
      (upload: { onStarted: () => void; signal: AbortSignal }) => {
        upload.onStarted();
        return runUntilAborted(upload);
      }
    );
    const names = ['a.pdf', 'b.pdf', 'c.pdf', 'later.pdf'];
    expect(names.length).toBe(SOURCE_UPLOAD_CONCURRENCY + 1);
    startSourceTransfer({
      importSources: vi.fn(),
      limits,
      local: names.map(request),
      uploadSource: uploadSource as never,
      workspaceId: 'ws_1',
    });
    await vi.waitFor(() =>
      expect(uploadSource).toHaveBeenCalledTimes(SOURCE_UPLOAD_CONCURRENCY)
    );
    const { batchId } = uploadSource.mock.calls[0][0] as unknown as {
      batchId: string;
    };
    // later.pdf waits for a.pdf's slot, so it starts, removed, only after
    // a.pdf's give-up has run.
    removeSourceTransfer('later.pdf');
    removeSourceTransfer('a.pdf');
    await vi.waitFor(() =>
      expect(post).toHaveBeenCalledWith(
        `/workspaces/ws_1/sources/batches/${batchId}/removed`,
        { source: 'upload', total: 4 }
      )
    );
    expect(post).toHaveBeenCalledTimes(1);
    expect(uploadSource).toHaveBeenCalledTimes(SOURCE_UPLOAD_CONCURRENCY);
    expect(userToast).not.toHaveBeenCalled();
  });

  // Upload-limits review r2 L1: the create is not aborted, so a file
  // removed while it is out is counted once, by its upload's cancel.
  it('counts a removal during its create once', async () => {
    let answer = (_: unknown) => undefined as void;
    post.mockImplementation((path: string) =>
      path.endsWith('/uploads')
        ? new Promise((resolve) => {
            answer = resolve;
          })
        : Promise.resolve(undefined)
    );
    del.mockResolvedValue(undefined);
    startSourceTransfer({
      importSources: vi.fn(),
      limits,
      local: [request('late.pdf')],
      uploadSource: (({
        onStarted,
        signal,
      }: {
        onStarted: () => void;
        signal: AbortSignal;
      }) =>
        uploadDirect('/workspaces/ws_1/sources/uploads', {}, new Blob(), {
          onStarted,
          signal,
        })) as never,
      workspaceId: 'ws_1',
    });
    await vi.waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    removeSourceTransfer('late.pdf');
    answer({ headers: {}, method: 'PUT', uploadId: 'up_late', url: '/b' });
    await vi.waitFor(() =>
      expect(useSourceTransfers.getState().unsent).toBe(0)
    );
    expect(del).toHaveBeenCalledWith(
      '/workspaces/ws_1/sources/uploads/up_late?reason=removed'
    );
    expect(post).toHaveBeenCalledTimes(1);
  });

  // Upload-limits review r2 L7: an importing row's remove aborts its import
  // request, and counts the file only when the server holds nothing of it.

  it('counts an import removed while it waits to retry', async () => {
    post.mockResolvedValue(undefined);
    const importSources = vi.fn().mockRejectedValue(
      new ApiError(429, 'Too Many Requests', undefined, {
        retryAfterSeconds: 30,
      })
    );
    startSourceTransfer({
      importSources: importSources as never,
      remote: [remote('paper.pdf')],
      uploadSource: vi.fn(),
      workspaceId: 'ws_1',
    });
    await vi.waitFor(() => expect(importSources).toHaveBeenCalledTimes(1));
    const { batchId } = importSources.mock.calls[0][0] as { batchId: string };
    removeSourceTransfer('paper.pdf');
    await vi.waitFor(() =>
      expect(post).toHaveBeenCalledWith(
        `/workspaces/ws_1/sources/batches/${batchId}/removed`,
        { source: 'import', total: 1 }
      )
    );
    expect(userToast).not.toHaveBeenCalled();
  });

  it('leaves an import removed during its request to the server', async () => {
    const importSources = vi.fn(runUntilAborted);
    startSourceTransfer({
      importSources: importSources as never,
      remote: [remote('paper.pdf')],
      uploadSource: vi.fn(),
      workspaceId: 'ws_1',
    });
    await vi.waitFor(() => expect(importSources).toHaveBeenCalledTimes(1));
    removeSourceTransfer('paper.pdf');
    await vi.waitFor(() =>
      expect(useSourceTransfers.getState().unsent).toBe(0)
    );
    // The request may have reached the server, which then counts the import.
    expect(post).not.toHaveBeenCalled();
    expect(importSources.mock.calls[0][0].signal.aborted).toBe(true);
  });
});

// Safari before 17.4 has no AbortSignal.any; uploads must not need it.
it('sends without AbortSignal.any', async () => {
  const any = Object.getOwnPropertyDescriptor(AbortSignal, 'any');
  Object.defineProperty(AbortSignal, 'any', {
    configurable: true,
    value: undefined,
  });
  try {
    startSourceTransfer({
      importSources: vi.fn(),
      limits,
      local: [request('old-safari.pdf')],
      uploadSource: (async () => ({ id: 'f_1' }) as SourceFile) as never,
      workspaceId: 'ws_1',
    });
    await vi.waitFor(() =>
      expect(useSourceTransfers.getState().transfers[0]?.stage).toBe('added')
    );
  } finally {
    if (any) Object.defineProperty(AbortSignal, 'any', any);
  }
});

describe('transfer status', () => {
  const transfer: SourceTransfer = {
    fileId: 'f_1',
    key: 'k',
    kind: 'pdf',
    name: 'paper.pdf',
    stage: 'added',
    uploadPct: 100,
    workspaceId: 'ws_1',
  };
  const file = (fields: Partial<SourceFile>) =>
    ({ id: 'f_1', indexed: true, name: 'paper.pdf', ...fields }) as SourceFile;

  it("labels a clone's background index copy", () => {
    expect(
      transferStatus(
        { ...transfer, copy: true },
        file({ ingestPct: 40, status: 'processing' })
      )
    ).toMatchObject({
      kind: 'progress',
      label: m.source_transfer_copying_index(),
      value: 40,
    });
  });

  it('follows the file through parsing to its terminal state', () => {
    expect(transferStatus(transfer, undefined)).toMatchObject({
      kind: 'progress',
      value: 0,
    });
    expect(
      transferStatus(transfer, file({ ingestPct: 60, status: 'processing' }))
    ).toMatchObject({ kind: 'progress', value: 60 });
    expect(transferStatus(transfer, file({ status: 'ready' })).kind).toBe(
      'done'
    );
    expect(transferStatus(transfer, file({ status: undefined })).kind).toBe(
      'done'
    );
    // Stored without an index is information, not a warning.
    expect(
      transferStatus(transfer, file({ indexed: false, status: 'ready' })).kind
    ).toBe('info');
    // So is a file over an ingest limit: it opens, only search skips it.
    expect(
      transferStatus(
        transfer,
        file({
          indexed: false,
          indexLimit: 'tabular_column_limit',
          status: 'ready',
        })
      )
    ).toMatchObject({
      detail: m.files_not_indexed_too_large(),
      kind: 'info',
    });
    expect(
      transferStatus(
        transfer,
        file({ indexed: false, indexLimit: 'element_limit', status: 'ready' })
      )
    ).toMatchObject({
      detail: m.files_not_indexed_too_many_elements(),
      kind: 'info',
    });
    expect(
      transferStatus(transfer, file({ indexed: false, status: 'failed' }))
    ).toMatchObject({ detail: m.files_not_indexed_failed(), kind: 'error' });
    // A failed file that is still indexed (a part missing) keeps answering
    // search, so AI still knows its contents.
    expect(
      transferStatus(transfer, file({ indexed: true, status: 'failed' }))
    ).toMatchObject({ detail: m.files_processing_error(), kind: 'error' });
  });

  // A legacy Office file keeps its name until its conversion renames it.
  it('labels a legacy Office file converting, and says so when that failed', () => {
    const legacy = (fields: Partial<SourceFile>) =>
      file({ indexed: false, name: 'essay.doc', ...fields });
    expect(
      transferStatus(transfer, legacy({ status: 'pending' }))
    ).toMatchObject({ kind: 'progress', label: m.source_transfer_queued() });
    // Too long for the label beside a bar: it takes the whole line.
    expect(transferStatus(transfer, legacy({ status: 'processing' }))).toEqual({
      kind: 'queued',
      label: m.files_converting(),
    });
    // Nothing was parsed: the label is the file tree's, not "Parsing failed".
    expect(transferStatus(transfer, legacy({ status: 'failed' }))).toEqual({
      detail: m.files_convert_failed(),
      kind: 'error',
      label: m.files_processing_error(),
    });
    // Ready and still .doc (a hand-in's file is stored, never converted):
    // plainly not indexed.
    expect(transferStatus(transfer, legacy({ status: 'ready' }))).toEqual({
      detail: m.files_not_indexed(),
      kind: 'info',
      label: m.source_transfer_not_searchable(),
    });
    // Converted: the new name parses like any upload.
    expect(
      transferStatus(
        transfer,
        legacy({ ingestPct: 20, name: 'essay.docx', status: 'processing' })
      )
    ).toMatchObject({ kind: 'progress', label: m.source_transfer_parsing() });
  });

  it('shows the transfer stage before the file exists', () => {
    expect(
      transferStatus({ ...transfer, stage: 'importing' }, undefined).kind
    ).toBe('indeterminate');
    // Waiting until it may be sent, then uploading.
    const uploading: SourceTransfer = {
      ...transfer,
      stage: 'uploading',
      uploadPct: 0,
    };
    expect(
      transferStatus({ ...uploading, sendWaiting: true }, undefined)
    ).toEqual({ kind: 'queued', label: m.source_transfer_upload_waiting() });
    expect(
      transferStatus({ ...uploading, sendWaiting: false }, undefined)
    ).toMatchObject({ label: m.source_transfer_uploading() });
    expect(
      transferStatus(
        { ...transfer, error: 'Storage limit reached', stage: 'failed' },
        undefined
      )
    ).toMatchObject({ detail: 'Storage limit reached', kind: 'error' });
  });
});
