import { Skeleton } from '@/components/ui/feedback';
import { FileLoading } from '@/features/files/FileStates';
import { useNoteEditorPrefs } from '@/features/notes/noteEditorPrefs';
import { m } from '@/i18n';
import { cn } from '@/lib/cn';
import { useOnlineStatus } from '@/lib/online';

/** The skeleton where nothing is stored yet: no words (Epo 2026-11-04). */
export function NoteSkeleton() {
  const displayWidth = useNoteEditorPrefs((state) => state.displayWidth);
  return (
    <div
      aria-label={m.a11y_loading()}
      className={cn(
        'note-column flex flex-col gap-2.5 pt-6',
        displayWidth === 'half' && 'max-w-[912px]'
      )}
      role="status"
    >
      {[45, 100, 85, 92, 65].map((width) => (
        <Skeleton className="h-4" key={width} style={{ width: `${width}%` }} />
      ))}
    </div>
  );
}

/** Nothing to paint yet: a wordless skeleton (Epo 2026-11-04), or while offline
 * the one true thing to say (C9). Light, so a file's pane can show it while a
 * material's chunk loads. */
export function MaterialLoading() {
  const online = useOnlineStatus();
  return online ? <NoteSkeleton /> : <FileLoading />;
}
