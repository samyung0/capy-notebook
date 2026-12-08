import { zodResolver } from '@hookform/resolvers/zod';
import {
  createContext,
  memo,
  useContext,
  useEffect,
  useRef,
  useState,
} from 'react';
import { useForm } from 'react-hook-form';
import { z } from 'zod';
import { updateMaterialBodyTitleMax } from '@/api/gen/validatorLimits';
import { useMoveMaterial, useTopics, useUpdateMaterial } from '@/api/hooks';
import type { Material } from '@/api/types';
import { Icon, type IconName } from '@/components/ui/Icon';
import {
  EditDetailsAction,
  ItemAction,
  ItemActionRow,
} from '@/features/materials/ItemActions';
import { MaterialBanner } from '@/features/materials/MaterialBanner';
import { EditorIcon } from '@/features/notes/EditorIcon';
import { useNoteEditorPrefs } from '@/features/notes/noteEditorPrefs';
import { MoveToTopicDialog } from '@/features/workspace/MoveToTopicDialog';
import { m } from '@/i18n';
import { cn } from '@/lib/cn';
import { whenIdle } from '@/lib/whenIdle';

const titleSchema = z.object({
  title: z.string().trim().min(1).max(updateMaterialBodyTitleMax),
});
type TitleFields = z.infer<typeof titleSchema>;
const LINE_BREAKS = /\s*[\r\n]+\s*/g;

/** Whether the browser sizes the title to its text itself (its
 * `field-sizing-content` class). Then nothing reads the title's height: read
 * just after a note's body went in, that read lays the whole note out first
 * (585 ms for a near-limit note opened read-only, at CI speed). */
const SIZES_ITSELF =
  typeof CSS !== 'undefined' && CSS.supports('field-sizing', 'content');

/** A title field is as tall as its text, where the browser does not size it. */
const autosize = (element: HTMLTextAreaElement | null) => {
  if (!element || SIZES_ITSELF) return;
  element.style.height = 'auto';
  element.style.height = `${element.scrollHeight}px`;
};

/** The note's Preview (or, open, Edit and Close), from the page that holds
 * its preview (NoteBody); none where a note only reads. */
export interface NotePreviewAction {
  busy: boolean;
  disabled: boolean;
  icon: IconName;
  label: string;
  onClick: () => void;
  onPointerDown?: () => void;
}
export const NotePreviewActionContext = createContext<NotePreviewAction | null>(
  null
);

/** Edit's toolbar toggle (NoteEditorCore), held in place by the paint before
 * it; none in View, which has no toolbar. */
export const NoteToolbarToggleContext = createContext<{
  onToggle: () => void;
  shown: boolean;
} | null>(null);

/** A note's text, block after block, for its word count. */
export function noteText(node: unknown): string {
  if (Array.isArray(node)) return node.map(noteText).join('\n');
  if (!node || typeof node !== 'object') return '';
  const { children, text } = node as { children?: unknown; text?: unknown };
  return typeof text === 'string' ? text : noteText(children);
}

/** Words as the reader's language counts them (a CJK run is several). */
export function countWords(text: string) {
  let count = 0;
  for (const part of new Intl.Segmenter(undefined, {
    granularity: 'word',
  }).segment(text))
    if (part.isWordLike) count++;
  return count;
}

/**
 * The top of a note's body (Epo 2026-11-10, mocks P1 and I1; 2026-12-08,
 * board Note B), in every view of a note: the quiet row of Preview, Toolbar
 * and Full width, the file's name as the title, and what the file carries
 * under it, always shown as Notion shows a page's properties.
 *
 * The title is the file's name, not text in the note: typing there and leaving
 * the field (or Enter) renames the file, and a rename from the header, the tree
 * or another tab shows here. `words` counts the note's words once the page is
 * idle. A note painted before its read answers has only its `title`: the same
 * box, read-only, with no properties yet.
 *
 * Its column is the body's `note-column`, capped at 912px unless the note is
 * full width.
 */
export const NoteHeading = memo(function NoteHeading({
  fullWidth,
  material,
  onEnter,
  readonly,
  title,
  words,
}: {
  fullWidth: boolean;
  /** Undefined until the file's read answers. */
  material: Material | undefined;
  /** Enter in the title: the note takes the caret. */
  onEnter?: () => void;
  readonly: boolean;
  title: string;
  words: () => number;
}) {
  return (
    // `note-editor` gives the title its body's font; the body's top 16px is
    // taken back, with the properties kept above the editable that now reaches
    // under it. Only the row, the title and the properties take the pointer:
    // the padding around them lies over the editable's top edge, which keeps
    // its clicks.
    <div
      className="note-editor pointer-events-none relative z-10 -mb-4"
      data-note-heading=""
    >
      {/* The note's banner, across the note's area (board NoteBanner). */}
      {material && (
        <MaterialBanner className="pointer-events-auto" material={material} />
      )}
      <div
        className={cn(
          // No query container here (`note-column-head`): one inside the
          // note's scroller stops WebKit holding a reader's place.
          'note-column',
          // Under a banner the row sits 22px below it (board NoteBanner).
          material?.cover ? 'pt-[22px]' : 'note-column-head',
          !fullWidth && 'max-w-[912px]'
        )}
      >
        <NoteActions material={material} />
        <NoteTitle
          material={material}
          onEnter={onEnter}
          readonly={readonly}
          title={title}
        />
        <NoteInfo material={material} readonly={readonly} words={words} />
      </div>
    </div>
  );
});

function NoteTitle({
  material,
  onEnter,
  readonly,
  title: name,
}: {
  material: Material | undefined;
  onEnter?: () => void;
  readonly: boolean;
  title: string;
}) {
  const { mutate: update } = useUpdateMaterial(material?.workspaceId ?? '');
  const { getValues, register, reset, setValue, trigger } =
    useForm<TitleFields>({
      defaultValues: { title: name },
      resolver: zodResolver(titleSchema),
    });
  const field = useRef<HTMLTextAreaElement | null>(null);
  // Whether this field was typed in since it last showed the file's name: only
  // then does leaving it rename, so a rename from elsewhere is never undone.
  const typed = useRef(false);
  // Bumped when the field is given a name to show: a reset writes the field
  // on the render after it, and only then can its height be measured.
  const [shown, setShown] = useState(0);
  const show = (title: string) => {
    typed.current = false;
    reset({ title });
    setShown((count) => count + 1);
  };
  // A rename from elsewhere shows here, unless this field is being typed in.
  useEffect(() => {
    if (!typed.current) show(name);
  }, [name]);
  // The field's height follows its text: when a name is shown, as it is typed
  // (onInput) and when its column's width changes.
  useEffect(() => autosize(field.current), [shown]);
  useEffect(() => {
    const element = field.current;
    if (!element || SIZES_ITSELF) return;
    let width = element.clientWidth;
    const observer = new ResizeObserver(() => {
      if (element.clientWidth === width) return;
      width = element.clientWidth;
      autosize(element);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const save = async () => {
    if (!(typed.current && material)) return;
    // An empty or too long name is not saved: the file keeps its name.
    if (!(await trigger('title'))) {
      show(name);
      return;
    }
    const title = getValues('title').trim();
    typed.current = false;
    if (title === name) return;
    update(
      { id: material.id, patch: { title } },
      // A rename that fails shows the file's name again, not the one refused,
      // unless the field is being typed in again by then.
      {
        onError: () => {
          if (!typed.current) show(name);
        },
      }
    );
  };

  const editable = !readonly && !!material?.capabilities.canEdit;
  const { ref, ...title } = register('title', { onBlur: () => void save() });
  return (
    <textarea
      {...title}
      aria-label={m.common_title()}
      // 40px at 700 from 768px, shrinking as the note's headings do (note-fs).
      className="note-fs field-sizing-content pointer-events-auto block w-full resize-none overflow-hidden bg-transparent py-[3px] font-bold text-fg leading-[1.2] outline-none placeholder:text-fg-muted"
      maxLength={updateMaterialBodyTitleMax}
      onInput={(event) => {
        typed.current = true;
        // A name is one line: pasted line breaks become spaces.
        const { value } = event.currentTarget;
        if (LINE_BREAKS.test(value))
          setValue('title', value.replace(LINE_BREAKS, ' '));
        autosize(event.currentTarget);
      }}
      onKeyDown={(event) => {
        if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
        event.preventDefault();
        onEnter?.();
      }}
      placeholder={m.note_title_placeholder()}
      readOnly={!editable}
      ref={(element) => {
        ref(element);
        field.current = element;
      }}
      rows={1}
      style={{ '--note-fs': 40 } as React.CSSProperties}
    />
  );
}

/** The row above the title; Full width only from md, where half narrows;
 * Edit details once the file is known, for its editors. */
function NoteActions({ material }: { material: Material | undefined }) {
  const preview = useContext(NotePreviewActionContext);
  const toolbar = useContext(NoteToolbarToggleContext);
  const displayWidth = useNoteEditorPrefs((state) => state.displayWidth);
  const setDisplayWidth = useNoteEditorPrefs((state) => state.setDisplayWidth);
  return (
    <ItemActionRow className="pointer-events-auto mb-2">
      {preview && (
        <ItemAction
          busy={preview.busy}
          disabled={preview.disabled}
          icon={<Icon name={preview.icon} size={16} />}
          onClick={preview.onClick}
          onPointerDown={preview.onPointerDown}
        >
          {preview.label}
        </ItemAction>
      )}
      {toolbar && (
        <ItemAction
          aria-label={
            toolbar.shown ? m.editor_toolbar_hide() : m.editor_toolbar_show()
          }
          aria-pressed={toolbar.shown}
          icon={<EditorIcon name="pencil" />}
          onClick={toolbar.onToggle}
        >
          {m.note_toolbar()}
        </ItemAction>
      )}
      <ItemAction
        aria-pressed={displayWidth === 'full'}
        className="max-md:hidden"
        icon={<EditorIcon name="width" />}
        onClick={() =>
          setDisplayWidth(displayWidth === 'half' ? 'full' : 'half')
        }
      >
        {m.note_full_width()}
      </ItemAction>
      {material && <EditDetailsAction material={material} />}
    </ItemActionRow>
  );
}

/** A property's name, its icon before it. */
function InfoName({ icon, label }: { icon: IconName; label: string }) {
  return (
    <dt className="flex items-center gap-2 text-fg-muted">
      <Icon name={icon} size={15} />
      {label}
    </dt>
  );
}

function NoteInfo({
  material,
  readonly,
  words,
}: {
  material: Material | undefined;
  readonly: boolean;
  words: () => number;
}) {
  const [moving, setMoving] = useState(false);
  const [count, setCount] = useState<number | null>(null);
  // Counted once the page is idle: a long note's walk stays off its open.
  const id = material?.id;
  useEffect(() => {
    if (id === undefined) return;
    return whenIdle(() => setCount(words()));
  }, [id]);
  const workspaceId = material?.workspaceId ?? '';
  // A failed topics read leaves Topic blank: it never takes the note down.
  const { data: topics } = useTopics(workspaceId, { errorBoundary: false });
  const { mutate: move } = useMoveMaterial(workspaceId);
  const topic = topics?.find(({ id }) => id === material?.topicId);
  const topicName = material?.topicId
    ? (topic?.name ?? '')
    : m.topic_other_files();
  // A standalone note has no topics to move between, as its header has no Move.
  const canMove =
    !readonly && !!material?.capabilities.canEdit && Boolean(workspaceId);
  // Its rows hold their height before the read answers, so nothing jumps.
  return (
    <>
      <dl
        aria-label={m.note_info()}
        className="pointer-events-auto mt-3 mb-3 grid grid-cols-[120px_1fr] gap-y-1.5 text-sm sm:grid-cols-[140px_1fr]"
      >
        <InfoName icon="folder" label={m.source_upload_topic()} />
        <dd className="min-h-5">
          {canMove && material ? (
            <button
              className="rounded-sm text-left hover:bg-surface-hover-bg"
              onClick={() => setMoving(true)}
              type="button"
            >
              {topicName}
            </button>
          ) : (
            material && topicName
          )}
        </dd>
        <InfoName icon="schedule" label={m.common_created()} />
        <dd>{material && new Date(material.createdAt).toLocaleDateString()}</dd>
        <InfoName icon="clock" label={m.note_info_updated()} />
        <dd>{material && new Date(material.updatedAt).toLocaleString()}</dd>
        <InfoName icon="text" label={m.note_info_words()} />
        <dd>{count === null ? '' : count.toLocaleString()}</dd>
      </dl>
      {moving && material && (
        <MoveToTopicDialog
          currentTopicId={material.topicId}
          onClose={() => setMoving(false)}
          onSelect={(topicId) => move({ id: material.id, topicId })}
          open
          topics={topics ?? []}
        />
      )}
    </>
  );
}
