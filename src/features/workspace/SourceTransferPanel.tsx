import { useQueries } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { fileQuery, filesQuery } from '@/api/hooks';
import type { SourceFile } from '@/api/types';
import {
  GoogleDriveMonoIcon,
  OneDriveMonoIcon,
} from '@/components/ui/BrandIcons';
import { Card } from '@/components/ui/Card';
import { FileIcon } from '@/components/ui/FileIcon';
import { Icon } from '@/components/ui/Icon';
import { IconButton } from '@/components/ui/IconButton';
import { ProgressBar } from '@/components/ui/ProgressBar';
import { userToast } from '@/components/ui/userToast';
import { fileIsIngesting } from '@/features/files/fileUtils';
import { QuizRunRows } from '@/features/makeQuiz/QuizRunRows';
import { dismissQuizRuns, useQuizRuns } from '@/features/makeQuiz/quizRuns';
import {
  allQuizWaitKeys,
  quizWaitKeys,
  removeQuizWait,
  useQuizWaitStates,
} from '@/features/makeQuiz/quizWaits';
import { m } from '@/i18n';
import { cn } from '@/lib/cn';
import { fileIconName } from '@/lib/fileIcons';
import { watchIngest } from './ingestPoll';
import {
  dismissSourceTransfers,
  removeSourceTransfer,
  type SourceProvider,
  type SourceTransfer,
  useSourceTransfers,
} from './sourceTransfers';
import { type TransferStatus, transferStatus } from './transferStatus';

const TERMINAL_ICON = {
  background: { className: 'text-fg-muted', name: 'clock' },
  done: { className: 'text-tint-success-fg', name: 'check' },
  error: { className: 'text-tint-error-fg', name: 'error' },
  info: { className: 'text-fg-muted', name: 'info' },
} as const;

export function ProviderIcon({
  className,
  provider,
}: {
  className?: string;
  provider: SourceProvider;
}) {
  return provider === 'google' ? (
    <GoogleDriveMonoIcon className={cn('size-4.25 shrink-0', className)} />
  ) : (
    <OneDriveMonoIcon className={cn('h-2.5 w-4 shrink-0', className)} />
  );
}

const isUnderway = ({ kind }: TransferStatus) =>
  kind === 'progress' || kind === 'indeterminate' || kind === 'queued';

function TransferRow({
  status,
  transfer,
}: {
  status: TransferStatus;
  transfer: SourceTransfer;
}) {
  return (
    <li
      className="flex flex-col gap-1 border-divider border-b px-4 py-2 last:border-0"
      data-transfer-status={status.kind}
    >
      <div className="flex items-center gap-2">
        <FileIcon
          className="size-4 shrink-0 -translate-y-px"
          name={fileIconName(transfer)}
        />
        <span className="min-w-0 flex-1 truncate font-medium text-sm">
          {transfer.name}
        </span>
        {transfer.provider && (
          <ProviderIcon
            className="text-fg-muted"
            provider={transfer.provider}
          />
        )}
        <IconButton
          className="-my-1 shrink-0 text-fg-muted"
          icon="x"
          // Remove cancels a file not yet sent, uploading or importing; past
          // that the button only hides its row.
          label={
            ['waiting', 'uploading', 'importing'].includes(transfer.stage)
              ? m.source_transfer_remove({ name: transfer.name })
              : m.source_transfer_hide({ name: transfer.name })
          }
          onClick={() => removeSourceTransfer(transfer.key)}
          size="xs"
        />
      </div>
      {/* One fixed-height line, so a row keeps its height when its progress
          bar turns into a status. */}
      <div className="flex h-5 items-center gap-2">
        {status.kind === 'queued' ? (
          // Its place in line, on the whole line: too long for the progress
          // label beside a bar.
          <span className="t-meta truncate pl-6 text-fg-muted">
            {status.label}
          </span>
        ) : status.kind === 'progress' || status.kind === 'indeterminate' ? (
          <div className="flex w-full items-center pl-6">
            <ProgressBar
              className="flex-1"
              height={4}
              indeterminate={status.kind === 'indeterminate'}
              value={status.kind === 'progress' ? status.value : undefined}
            />
            <span className="t-meta w-18 shrink-0 text-right text-fg-muted">
              {status.label}
            </span>
          </div>
        ) : (
          <div className="flex w-full items-center gap-2 pl-0.5">
            <Icon
              className={cn(
                'size-3.5 shrink-0',
                TERMINAL_ICON[status.kind].className
              )}
              name={TERMINAL_ICON[status.kind].name}
              strokeWidth={2}
            />
            {/* The label takes its icon's colour. */}
            <span
              className={cn(
                't-meta translate-y-px',
                TERMINAL_ICON[status.kind].className
              )}
            >
              {status.label}
            </span>
          </div>
        )}
      </div>
      {'detail' in status && status.detail && (
        <p
          className={cn('t-meta pl-6', {
            'text-fg-muted': status.kind !== 'error',
            'text-tint-error-fg': status.kind === 'error',
          })}
        >
          {status.detail}
        </p>
      )}
    </li>
  );
}

function useUnsentBeforeUnload(unsent: number) {
  useEffect(() => {
    if (unsent === 0) return;
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [unsent]);
}

// Transfers whose file was refused for its figures or tables, toasted once.
const elementLimitToasted = new Set<string>();

/** A file the parser refused for too many figures or tables gets its own
 * toast, besides its row. */
function useElementLimitToasts(
  rows: { file: SourceFile | undefined; transfer: SourceTransfer }[]
) {
  useEffect(() => {
    for (const { file, transfer } of rows) {
      if (
        file?.indexLimit !== 'element_limit' ||
        elementLimitToasted.has(transfer.key)
      ) {
        continue;
      }
      elementLimitToasted.add(transfer.key);
      userToast({
        description: transfer.name,
        title: m.source_transfer_too_many_elements(),
        variant: 'warning',
      });
    }
  });
}

/** The rows' files still ingesting are asked after together (ingestPoll.ts):
 * the event stream follows only the open workspace. */
function useIngestWatches(
  rows: { file: SourceFile | undefined; transfer: SourceTransfer }[]
) {
  const ingesting = rows
    .flatMap(({ file, transfer }) =>
      transfer.fileId && (!file || fileIsIngesting(file.status))
        ? [transfer.fileId]
        : []
    )
    .join(',');
  useEffect(() => {
    if (!ingesting) return;
    const unwatches = ingesting.split(',').map((id) => watchIngest(id));
    return () => {
      for (const unwatch of unwatches) unwatch();
    };
  }, [ingesting]);
}

/** Bottom-right list of every upload and import, from the first byte to the
 * parsed file. Closing it only hides the rows; the transfers keep running. */
export function SourceTransferPanel() {
  const transfers = useSourceTransfers((state) => state.transfers);
  const unsent = useSourceTransfers((state) => state.unsent);
  useUnsentBeforeUnload(unsent);
  const fileIdsByWorkspace = new Map<string, string[]>();
  // A standalone file reads its own query, which the owner's notification
  // stream patches with its ingest progress.
  const standaloneIds: string[] = [];
  for (const { fileId, workspaceId } of transfers) {
    if (!fileId) continue;
    if (!workspaceId) {
      standaloneIds.push(fileId);
      continue;
    }
    fileIdsByWorkspace.set(workspaceId, [
      ...(fileIdsByWorkspace.get(workspaceId) ?? []),
      fileId,
    ]);
  }
  const fileLists = useQueries({
    queries: [...fileIdsByWorkspace.keys()].map(filesQuery),
  });
  const standaloneFiles = useQueries({
    queries: standaloneIds.map((fileId) => fileQuery(fileId)),
  });
  const files = new Map(
    [
      ...fileLists.flatMap(({ data }) => data ?? []),
      ...standaloneFiles.flatMap(({ data }) => (data ? [data] : [])),
    ].map((file) => [file.id, file])
  );
  const rows = transfers.map((transfer) => {
    const file = transfer.fileId ? files.get(transfer.fileId) : undefined;
    return {
      file,
      status: transferStatus(transfer, file),
      // The stored name: a legacy Office file is renamed once converted.
      transfer: file ? { ...transfer, name: file.name } : transfer,
    };
  });
  useElementLimitToasts(rows);
  useIngestWatches(rows);
  const quizRuns = useQuizRuns((state) => state.runs);
  const quizWaits = useQuizWaitStates();
  // Waits the panel's close hid while they read: they come back when they end.
  const [closedWaits, setClosedWaits] = useState<string[]>([]);
  // One row at a time for a quiz's files (Epo 2026-11-05): their uploads while they
  // read, then the quiz's. What still sends after a failure keeps its row.
  const shownRows = rows.filter(({ status, transfer }) => {
    const owner = quizWaits.find(({ wait }) =>
      quizWaitKeys(wait).includes(transfer.key)
    );
    if (!owner) return true;
    if (closedWaits.includes(owner.wait.id)) return false;
    return (
      owner.status === 'reading' ||
      (owner.status === 'failed' && isUnderway(status))
    );
  });
  const shownWaits = quizWaits.filter(({ status, wait }) => {
    if (status !== 'reading') return true;
    if (closedWaits.includes(wait.id)) return false;
    const keys = quizWaitKeys(wait);
    return !rows.some(
      ({ status: row, transfer }) =>
        keys.includes(transfer.key) && isUnderway(row)
    );
  });
  const allDone =
    shownRows.length > 0 &&
    shownRows.every(({ status }) => status.kind === 'done');
  // Every file through: the panel closes itself after a moment.
  useEffect(() => {
    if (!allDone) return;
    const timer = setTimeout(
      () => dismissSourceTransfers(allQuizWaitKeys()),
      3000
    );
    return () => clearTimeout(timer);
  }, [allDone]);
  if (shownRows.length + quizRuns.length + shownWaits.length === 0) return null;
  const finished = shownRows.filter(({ status }) => !isUnderway(status)).length;

  return createPortal(
    <Card
      border="solid"
      // Same overlay surface, line and shadow as dialogs and dropdowns.
      className="pointer-events-auto fixed right-4 bottom-4 z-40 block w-96 max-w-[calc(100vw-2rem)] border-overlay-line bg-overlay p-1 shadow-pop sm:right-6 sm:bottom-6"
      data-testid="source-transfer-panel"
      radius="card"
    >
      <IconButton
        className="absolute -top-2.5 -left-2.5 size-6.5 rounded-full border border-divider bg-surface p-0 text-fg-secondary shadow-card hover:bg-surface-hover-bg"
        icon="x"
        label={m.action_close()}
        onClick={() => {
          for (const { status, wait } of quizWaits)
            if (status !== 'reading') removeQuizWait(wait);
          dismissSourceTransfers(allQuizWaitKeys());
          dismissQuizRuns();
          setClosedWaits(quizWaits.map(({ wait }) => wait.id));
        }}
        size="xs"
        strokeWidth={2}
      />
      {shownRows.length > 0 && (
        <>
          <div className="flex h-9 items-center border-divider border-b px-4 py-2">
            <span className="t-label text-fg-muted">
              {m.source_transfers_heading({
                count: shownRows.length,
                done: finished,
              })}
            </span>
          </div>
          <ul className="max-h-60 overflow-y-auto">
            {shownRows.map(({ status, transfer }) => (
              <TransferRow
                key={transfer.key}
                status={status}
                transfer={transfer}
              />
            ))}
          </ul>
        </>
      )}
      <QuizRunRows waits={shownWaits} />
    </Card>,
    document.body
  );
}
