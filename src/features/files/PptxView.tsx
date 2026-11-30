import { useCallback } from 'react';
import type { SourceFile } from '@/api/types';
import { Skeleton } from '@/components/ui/feedback';
import { SlideFilm } from '@/features/films/SlideFilm';
import { SlideFilmPicker } from '@/features/films/SlideFilmPicker';
import { m } from '@/i18n';
import { cn } from '@/lib/cn';
import { FileError, FileUnavailable, SourceBanners } from './FileStates';
import { useReportEditorStatus } from './fileModeContext';
import { OfficeHeader } from './OfficeMenuBar';
import type { OfficeCitation } from './officeProtocol';
import { type OfficeSwap, useOfficeRuntime } from './useOfficeRuntime';
import { sourceHeaderStatus } from './useSourceSession';

export default function PptxView({
  canEdit,
  citation,
  file,
  startEditing = false,
  swap,
}: {
  canEdit: boolean;
  citation?: OfficeCitation;
  file: SourceFile;
  startEditing?: boolean;
  swap?: OfficeSwap;
}) {
  const runtime = useOfficeRuntime({
    canEdit,
    citation,
    file,
    format: 'pptx',
    initialMode: startEditing ? 'edit' : 'view',
    revision: file.revision,
    swap,
  });

  const { iframeRef, setSlideFilm } = runtime;
  const closeFilm = useCallback(
    (back: boolean) => {
      setSlideFilm(null);
      if (back) iframeRef.current?.focus();
    },
    [iframeRef, setSlideFilm]
  );

  useReportEditorStatus(
    sourceHeaderStatus(runtime.status, {
      busy: runtime.saving || runtime.handoff,
      editing: runtime.mode === 'edit',
    }),
    runtime.slowed
  );

  if (runtime.unavailable)
    return <FileUnavailable kind={runtime.unavailable} />;

  if (runtime.error && !runtime.analysis && runtime.mode === 'view') {
    return (
      <FileError
        errorId={runtime.errorId}
        onRetry={runtime.retryView}
        title={m.files_pptx_failed()}
      />
    );
  }
  return (
    <div className="flex h-full min-h-[60vh] flex-col">
      <SourceBanners
        actions={[
          ...(runtime.mode === 'view'
            ? [{ label: m.error_action_retry(), onClick: runtime.retryView }]
            : runtime.crashed
              ? [
                  {
                    label: m.error_action_reload(),
                    onClick: runtime.reopenEditor,
                  },
                ]
              : [
                  {
                    label: m.source_edit_download_draft(),
                    onClick: () => {
                      void runtime.downloadDraft().catch(() => {});
                    },
                  },
                ]),
        ]}
        banner={runtime.banner}
        discarding={runtime.discarding}
        error={runtime.error}
        onDiscard={() => {
          void runtime.discardDraft();
        }}
        onDownload={() => {
          void runtime.downloadDraft().catch(() => {});
        }}
        onRetry={runtime.retryHeld}
        paused={runtime.paused}
        pausedAtOpen={runtime.pausedAtOpen}
        readOnly={runtime.readOnly}
        // A newer version swaps the view (OfficeFileView); only the
        // maintenance pause keeps its banner.
        replaced={runtime.replaced && runtime.paused}
        retrying={runtime.retryingHeld}
        storageFull={runtime.storageFull}
      />
      <OfficeHeader
        canEdit={canEdit}
        label={
          runtime.ready
            ? runtime.mode === 'view' &&
              runtime.analysis?.format === 'pptx' &&
              m.files_office_slide_count({
                count: runtime.analysis.slideCount,
              })
            : m.files_office_opening_presentation()
        }
        runtime={runtime}
      />
      {/* A show the browser did not put in full screen still gets the page.
          Capy's full screen takes this box: the frame and a slide's film. */}
      <div
        className={cn(
          'relative min-h-0 flex-1',
          runtime.presenting && 'fixed inset-0 z-[2147483000]'
        )}
        ref={runtime.stageRef}
      >
        {!runtime.analysis && runtime.mode === 'view' && (
          <Skeleton className="absolute inset-0 h-full w-full" />
        )}
        <iframe
          allow={runtime.iframeAllow}
          className="h-full w-full border-0"
          key={runtime.iframeKey}
          ref={runtime.iframeRef}
          sandbox={runtime.iframeSandbox}
          src={runtime.iframeUrl}
          title={m.files_office_presentation_frame_title({ name: file.name })}
        />
        {runtime.slideFilm && (
          <SlideFilm
            fileId={runtime.slideFilm.fileId}
            key={`${runtime.slideFilm.fileId}:${runtime.slideFilm.rect.x}:${runtime.slideFilm.rect.y}`}
            onClose={closeFilm}
            rect={runtime.slideFilm.rect}
          />
        )}
      </div>
      {runtime.filmPicker && (
        <SlideFilmPicker
          onClose={() => runtime.setFilmPicker(false)}
          onInsert={runtime.insertFilmPicture}
          workspaceId={file.workspaceId}
        />
      )}
    </div>
  );
}
