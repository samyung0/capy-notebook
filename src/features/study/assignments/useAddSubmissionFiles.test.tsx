import { parseHTML } from 'linkedom';
import { act } from 'react';
import { expect, it, vi } from 'vitest';
import { SUBMISSION_FILES_MAX } from '@/api/limits.generated';
import type { PaperFile } from '@/api/types';
import { getLocale, m } from '@/i18n';

getLocale();
const { document, window } = parseHTML(
  '<!doctype html><html><body><div id="root"></div></body></html>'
);
Object.assign(globalThis, { document, IS_REACT_ACT_ENVIRONMENT: true, window });

const upload = vi.hoisted(() => vi.fn());
const compress = vi.hoisted(() => vi.fn());
const toast = vi.hoisted(() => vi.fn());
vi.mock('@/api/hooks', () => ({
  useSourceUploadPolicy: () => ({
    data: {
      imageMaxBytes: 2 << 20,
      kinds: [
        { extensions: ['.jpg'], kind: 'image' },
        { extensions: ['.pdf'], kind: 'pdf' },
      ],
      maxBytes: 10 << 20,
    },
  }),
  useUploadSource: () => ({ mutateAsync: upload }),
}));
vi.mock('@/features/workspace/sourceCompress', () => ({
  compressSource: compress,
}));
const paperPages = vi.hoisted(() => vi.fn());
vi.mock('@/features/files/pagesPdf', () => ({ paperPagesPdf: paperPages }));
vi.mock('@/components/ui/userToast', () => ({ userToast: toast }));
// The normal upload's browser analysis, by file name: a PDF opens unless a
// test names why it can't.
const refused = vi.hoisted(() => new Map<string, string>());
vi.mock('@/features/workspace/sourceAnalysis', async (original) => {
  const actual =
    await original<typeof import('@/features/workspace/sourceAnalysis')>();
  return {
    ...actual,
    localSourceAnalysisInput: (file: File) =>
      file.name.endsWith('.pdf') ? { key: file.name, name: file.name } : null,
    SourceAnalysisQueue: class {
      enqueue({ input }: { input: { name: string } }) {
        const code = refused.get(input.name);
        return {
          cancel: () => undefined,
          promise: code
            ? Promise.reject(
                new actual.SourceAnalysisError(
                  code as 'password_protected' | 'unreadable',
                  code
                )
              )
            : Promise.resolve({}),
        };
      }
      dispose() {}
    },
  };
});

const { createRoot } = await import('react-dom/client');
const { PAPER_MAX_PAGES, useAddSubmissionFiles } = await import(
  './useAddSubmissionFiles'
);

// Finding 3: a phone photo is compressed to the image caps before its upload,
// as any upload's is; a PDF goes as pictures of its pages.
it('compresses a photo and draws a PDF before they join the paper', async () => {
  const shrunk = new File(['small'], 'photo.jpg', { type: 'image/jpeg' });
  compress.mockResolvedValue({ file: shrunk, removed: 0 });
  const pictures = new File(['%PDF pictures'], 'paper.pdf');
  paperPages.mockResolvedValue(pictures);
  upload.mockResolvedValue({});
  let add: ReturnType<typeof useAddSubmissionFiles>['add'] = async () => {};
  function Probe() {
    add = useAddSubmissionFiles({ attemptId: 'at1' }, true).add;
    return null;
  }
  const root = createRoot(document.getElementById('root')!);
  await act(async () => root.render(<Probe />));
  const photo = new File(['a big photo'], 'photo.jpg', { type: 'image/jpeg' });
  const pdf = new File(['%PDF'], 'paper.pdf', { type: 'application/pdf' });
  await act(() => add([photo, pdf], []));
  expect(compress).toHaveBeenCalledTimes(1);
  expect(compress.mock.calls[0][0]).toMatchObject({
    compression: 'image',
    file: photo,
    imageMaxBytes: 2 << 20,
    maxBytes: 10 << 20,
  });
  expect(upload.mock.calls.map(([body]) => body.file)).toEqual([
    shrunk,
    pictures,
  ]);
  expect(paperPages).toHaveBeenCalledWith(
    pdf,
    PAPER_MAX_PAGES,
    expect.any(Function)
  );
  expect(upload.mock.calls[0][0]).toMatchObject({
    attemptId: 'at1',
    batchTotal: 2,
    kind: 'image',
  });
  act(() => root.unmount());
});

// The bounds are the same on every plan (Epo 2026-11-25): an eleventh file is
// refused before anything uploads.
it('refuses a pick past the submission file count', async () => {
  upload.mockReset();
  toast.mockReset();
  let add: ReturnType<typeof useAddSubmissionFiles>['add'] = async () => {};
  function Probe() {
    add = useAddSubmissionFiles({ handInId: 'as1' }, false).add;
    return null;
  }
  const root = createRoot(document.getElementById('root')!);
  await act(async () => root.render(<Probe />));
  const held = Array.from({ length: SUBMISSION_FILES_MAX - 1 }, (_, i) => ({
    id: `f${i}`,
    kind: 'pdf',
    name: `page ${i}.pdf`,
    sizeBytes: 1024,
    status: 'ready',
  })) as PaperFile[];
  const pdf = (name: string) =>
    new File(['%PDF'], name, { type: 'application/pdf' });
  await act(() => add([pdf('a.pdf'), pdf('b.pdf')], held));
  expect(toast).toHaveBeenCalledWith(
    expect.objectContaining({
      title: m.assignment_files_too_many({ max: SUBMISSION_FILES_MAX }),
    })
  );
  expect(upload).not.toHaveBeenCalled();
  act(() => root.unmount());
});

// Q726 A: a password-protected or damaged PDF is refused as it is picked, with
// its own message, and the other picked files still upload.
it.each([
  ['a read paper', true],
  ['one marked by hand', false],
])(
  'refuses a password-protected and a damaged PDF of %s, uploading the rest',
  async (_, read) => {
    refused.set('locked.pdf', 'password_protected');
    refused.set('broken.pdf', 'unreadable');
    const { PdfPageError } = await import('@/features/files/pdfPages');
    upload.mockReset();
    upload.mockResolvedValue({});
    toast.mockReset();
    // A read paper's PDF is opened once, by drawing its pages.
    paperPages.mockImplementation(async (file: File) => {
      if (file.name === 'locked.pdf')
        throw new PdfPageError('locked', undefined, 'password');
      if (file.name === 'broken.pdf')
        throw new PdfPageError('broken', undefined, 'damaged');
      return file;
    });
    let add: ReturnType<typeof useAddSubmissionFiles>['add'] = async () => {};
    function Probe() {
      add = useAddSubmissionFiles({ attemptId: 'at1' }, read).add;
      return null;
    }
    const root = createRoot(document.getElementById('root')!);
    await act(async () => root.render(<Probe />));
    const pdf = (name: string) =>
      new File(['%PDF'], name, { type: 'application/pdf' });
    const good = pdf('answers.pdf');
    await act(() => add([pdf('locked.pdf'), good, pdf('broken.pdf')], []));
    expect(toast.mock.calls.map(([body]) => body.title)).toEqual([
      m.assignment_paper_password(),
      m.assignment_paper_damaged(),
    ]);
    expect(upload).toHaveBeenCalledTimes(1);
    expect(upload.mock.calls[0][0]).toMatchObject({ file: good });
    refused.clear();
    act(() => root.unmount());
  }
);

// One bar a file, from drawing its pages to its last byte sent; the next file
// is prepared while one uploads.
it('shows each file preparing, then uploading, in one bar', async () => {
  upload.mockReset();
  paperPages.mockReset();
  const steps: Record<string, () => void> = {};
  const step = (name: string) =>
    new Promise<void>((resolve) => {
      steps[name] = resolve;
    });
  let drawing: (pct: number) => void = () => undefined;
  let sending: (pct: number) => void = () => undefined;
  paperPages.mockImplementation(async (file: File, _max, onProgress) => {
    drawing = onProgress;
    await step(`draw ${file.name}`);
    return new File(['pictures'], file.name);
  });
  upload.mockImplementation(async ({ onUploadProgress, picked }) => {
    sending = onUploadProgress;
    await step(`send ${picked.name}`);
    return { id: `f_${picked.name}` };
  });
  let hook = {} as ReturnType<typeof useAddSubmissionFiles>;
  function Probe() {
    hook = useAddSubmissionFiles({ attemptId: 'at1' }, true);
    return null;
  }
  const rows = () =>
    hook.uploading.map(({ name, pct, stage }) => `${name} ${stage} ${pct}`);
  const root = createRoot(document.getElementById('root')!);
  await act(async () => root.render(<Probe />));
  const pdf = (name: string) =>
    new File(['%PDF'], name, { type: 'application/pdf' });
  const stored = vi.fn();
  const fits = async () => {
    await step('count');
    return true;
  };
  const first = pdf('a.pdf');
  let added = Promise.resolve();
  await act(async () => {
    added = hook.add([first, pdf('b.pdf')], [], { fits, onStored: stored });
  });
  // Shown, and Submit held, while the pages are counted.
  expect(rows()).toEqual(['a.pdf waiting 0', 'b.pdf waiting 0']);
  await act(async () => steps.count());
  await act(async () => drawing(50));
  expect(rows()).toEqual(['a.pdf preparing 15', 'b.pdf waiting 0']);
  await act(async () => steps['draw a.pdf']());
  await act(async () => sending(50));
  expect(rows()).toEqual(['a.pdf uploading 65', 'b.pdf preparing 0']);
  await act(async () => steps['draw b.pdf']());
  expect(rows()).toEqual(['a.pdf uploading 65', 'b.pdf waiting 30']);
  await act(async () => steps['send a.pdf']());
  expect(stored).toHaveBeenCalledWith(first, 'f_a.pdf');
  expect(rows()).toEqual(['b.pdf uploading 30']);
  await act(async () => {
    steps['send b.pdf']();
    await added;
  });
  expect(rows()).toEqual([]);
  act(() => root.unmount());
});
