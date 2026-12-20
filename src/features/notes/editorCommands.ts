import { ListStyleType } from '@platejs/list';
import { KEYS } from 'platejs';
import type { IconName } from '@/components/ui/Icon';
import type { Question } from '@/features/questions/types';
import { m } from '@/i18n';
import { uid } from '@/lib/id';
import { atBlockCap, toastBlockCap } from './blocks/countCaps';
import type { NoteBlockDialogsApi } from './blocks/dialogContext';
import { openOnMount } from './blocks/openFigure';
import { customBlockNode } from './blocks/shared';
import type { NoteVisualBlock } from './blocks/VisualBlockDialog';
import { toggleEditorBlock, toggleNoteList } from './editorTransforms';
import { displayAfterEmptyItem, displayFormula } from './equationPlugins';
import { insertEditorNode, type NoteEditorInstance } from './insertEditorNode';
import { insertMediaPlaceholder } from './insertMediaPlaceholder';
import { insertInlineEquation } from './mathInsert';
import type { EditorCommandGroup, EditorWidgetId } from './noteEditorPrefs';
import { COLUMN_LAYOUTS } from './richBlockConfig';
import { newTableViewBlock, TABLE_VIEW_TYPE } from './tableView/model';
import { insertYouTubeEmbed } from './youtube';

export { insertEditorNode, type NoteEditorInstance } from './insertEditorNode';
export { insertInlineEquation, insertMathTemplate } from './mathInsert';

export type { EditorCommandGroup } from './noteEditorPrefs';

export interface EditorCommand {
  description: string;
  focusEditor?: boolean;
  group: EditorCommandGroup;
  icon: IconName;
  id: string;
  keywords?: string[];
  label: string;
  run: (
    editor: NoteEditorInstance,
    dialogs?: NoteBlockDialogsApi | null
  ) => void;
  shortcut?: string;
  widget?: EditorWidgetId;
}

export function emptyParagraph() {
  return { children: [{ text: '' }], type: 'p' };
}

function newVisualBlock(type: NoteVisualBlock['type']): NoteVisualBlock {
  switch (type) {
    case 'chart':
      return {
        kind: 'bar',
        labels: [''],
        series: [{ name: '', values: [null] }],
        title: '',
        type,
      };
    // A line through (0, 0) and (1, 1), which saves as it opens (Epo 2026-10-17).
    case 'plot':
      return {
        kind: 'line',
        series: [
          {
            name: '',
            points: [
              [0, 0],
              [1, 1],
            ],
          },
        ],
        title: '',
        type,
        xTitle: '',
        yTitle: '',
      };
    case 'graph':
      return {
        board: { axis: true, bbox: [-7.5, 5, 7.5, -5], grid: false },
        // A new graph starts drawing y = x (Epo 2026-10-26). It goes into
        // the note at once, so it holds no description: the note's figure
        // check refuses a blank one.
        elements: [
          { id: crypto.randomUUID(), latex: 'y=x', type: 'expression' },
        ],
        height: 400,
        type,
        width: 600,
      };
  }
}

const visualLabels = {
  chart: m.editor_chart,
  graph: m.editor_graph,
  plot: m.editor_plot,
} satisfies Record<NoteVisualBlock['type'], () => string>;

export function columnGroupFromWidths(widths: readonly string[]) {
  return {
    children: widths.map((width) => ({
      children: [emptyParagraph()],
      type: KEYS.column,
      width,
    })),
    type: KEYS.columnGroup,
  };
}

function blockCommand(
  id: string,
  label: () => string,
  type: string,
  icon: IconName,
  group: EditorCommandGroup,
  keywords: string[] = [],
  shortcut?: string
) {
  return {
    get description() {
      return m.editor_cmd_turn_into({ label: label() });
    },
    group,
    icon,
    id,
    keywords,
    get label() {
      return label();
    },
    run: (editor: NoteEditorInstance) => {
      editor.tf.focus();
      toggleEditorBlock(editor, type);
    },
    shortcut,
  } satisfies EditorCommand;
}

function listCommand(
  id: string,
  label: () => string,
  listStyleType: string,
  icon: IconName,
  keywords: string[] = []
) {
  return {
    get description() {
      return m.editor_cmd_create_indented({ label: label() });
    },
    group: 'blockDecorations',
    icon,
    id,
    keywords,
    get label() {
      return label();
    },
    run: (editor: NoteEditorInstance) => {
      editor.tf.focus();
      toggleNoteList(editor, { listStyleType });
    },
  } satisfies EditorCommand;
}

function columnCommand(
  id: string,
  label: () => string,
  widths: readonly string[],
  icon: IconName,
  keywords: string[] = []
) {
  return {
    get description() {
      return m.editor_cmd_insert({ label: label() });
    },
    group: 'blockElements',
    icon,
    id,
    keywords,
    get label() {
      return label();
    },
    run: (editor: NoteEditorInstance) =>
      insertEditorNode(editor, columnGroupFromWidths(widths)),
    widget: 'columns',
  } satisfies EditorCommand;
}

/** A new quiz block starts with one question to edit rather than only Add
 * question (Epo 2026-10-25). */
function starterQuestion(): Question {
  return {
    id: crypto.randomUUID(),
    labels: 'letters',
    layout: 'paper',
    parts: [
      {
        answer: { correct: [1], options: ['3', '4', '5', '6'], type: 'mcq' },
        blocks: [{ text: m.editor_starter_question(), type: 'text' }],
        id: crypto.randomUUID(),
        marks: 1,
        solution: [],
      },
    ],
    stem: [],
  };
}

export const EDITOR_COMMANDS: EditorCommand[] = [
  blockCommand(
    'paragraph',
    () => m.editor_block_text(),
    'p',
    'paragraph',
    'general',
    ['paragraph', 'plain']
  ),
  blockCommand(
    'heading-1',
    () => m.editor_heading_1(),
    'h1',
    'heading1',
    'general',
    ['title', 'h1'],
    'Ctrl+Alt+1'
  ),
  blockCommand(
    'heading-2',
    () => m.editor_heading_2(),
    'h2',
    'heading2',
    'general',
    ['subtitle', 'h2'],
    'Ctrl+Alt+2'
  ),
  blockCommand(
    'heading-3',
    () => m.editor_heading_3(),
    'h3',
    'heading3',
    'general',
    ['section', 'h3'],
    'Ctrl+Alt+3'
  ),
  blockCommand(
    'heading-4',
    () => m.editor_heading_4(),
    'h4',
    'heading1',
    'general',
    ['h4']
  ),
  blockCommand(
    'heading-5',
    () => m.editor_heading_5(),
    'h5',
    'heading2',
    'general',
    ['h5']
  ),
  blockCommand(
    'heading-6',
    () => m.editor_heading_6(),
    'h6',
    'heading3',
    'general',
    ['h6']
  ),
  blockCommand(
    'quote',
    () => m.editor_blockquote(),
    'blockquote',
    'quote',
    'general',
    ['quote', 'citation'],
    'Ctrl+Shift+.'
  ),
  blockCommand(
    'code-block',
    () => m.editor_code_block(),
    'code_block',
    'braces',
    'general',
    ['code', 'pre'],
    'Ctrl+Alt+8'
  ),
  {
    get description() {
      return m.editor_cmd_divider();
    },
    group: 'general',
    icon: 'minus',
    id: 'divider',
    get label() {
      return m.editor_divider();
    },
    run: (editor) =>
      insertEditorNode(editor, { children: [{ text: '' }], type: KEYS.hr }),
  },
  listCommand(
    'bulleted-list',
    () => m.editor_bulleted_list(),
    ListStyleType.Disc,
    'list',
    ['unordered', 'ul', 'bullet']
  ),
  listCommand(
    'numbered-list',
    () => m.editor_numbered_list(),
    ListStyleType.Decimal,
    'listOrdered',
    ['ordered', 'ol', 'number']
  ),
  listCommand('task-list', () => m.editor_task_list(), KEYS.listTodo, 'todo', [
    'todo',
    'checklist',
  ]),
  {
    get description() {
      return m.editor_cmd_table();
    },
    group: 'blockElements',
    icon: 'table',
    id: 'table',
    get label() {
      return m.editor_table();
    },
    run: (editor) =>
      insertEditorNode(editor, {
        children: [0, 1].map(() => ({
          children: [0, 1].map(() => ({
            children: [emptyParagraph()],
            type: KEYS.td,
          })),
          type: KEYS.tr,
        })),
        type: KEYS.table,
      }),
    widget: 'table',
  },
  {
    get description() {
      return m.editor_cmd_table_view();
    },
    group: 'blockElements',
    icon: 'tableView',
    id: 'table-view',
    keywords: ['database', 'kanban'],
    get label() {
      return m.editor_table_view();
    },
    run: (editor) => {
      if (insideContainer(editor)) return;
      if (atBlockCap(editor.children, TABLE_VIEW_TYPE)) {
        toastBlockCap(TABLE_VIEW_TYPE);
        return;
      }
      insertEditorNode(editor, {
        block: newTableViewBlock({
          done: m.table_view_done(),
          kanban: m.table_view_kanban(),
          name: m.table_view_name(),
          notYet: m.table_view_not_yet(),
          revising: m.table_view_revising(),
          status: m.table_view_status(),
          table: m.editor_table(),
        }),
        children: [{ text: '' }],
        id: uid('table_view'),
        type: 'table_view',
      });
    },
    widget: 'table',
  },
  {
    get description() {
      return m.editor_cmd_callout();
    },
    group: 'blockElements',
    icon: 'info',
    id: 'callout',
    get label() {
      return m.editor_callout();
    },
    run: (editor) =>
      insertEditorNode(editor, {
        children: [emptyParagraph()],
        type: KEYS.callout,
        variant: 'info',
      }),
    widget: 'callout',
  },
  ...COLUMN_LAYOUTS.map((layout) =>
    columnCommand(
      layout.value === 'equal-2' ? 'columns' : `columns-${layout.value}`,
      layout.value === 'equal-2'
        ? () => m.editor_two_columns()
        : () => layout.label,
      layout.widths,
      layout.value === 'equal-3'
        ? 'columns3'
        : layout.value === 'left-wide'
          ? 'panelRight'
          : layout.value === 'right-wide'
            ? 'panelLeft'
            : 'columns2',
      ['columns', 'layout']
    )
  ),
  {
    get description() {
      return m.editor_cmd_image();
    },
    group: 'fileOperations',
    icon: 'image',
    id: 'image',
    get label() {
      return m.editor_image();
    },
    run: (editor) => insertMediaPlaceholder(editor, 'img'),
    widget: 'media',
  },
  {
    get description() {
      return m.editor_cmd_youtube();
    },
    group: 'fileOperations',
    icon: 'externalLink',
    id: 'youtube',
    get label() {
      return m.editor_youtube_embed();
    },
    run: (editor, dialogs) =>
      dialogs?.openYouTube(undefined, (videoId) => {
        insertYouTubeEmbed(editor, videoId);
      }),
    widget: 'media',
  },
  {
    get description() {
      return m.editor_cmd_audio();
    },
    group: 'fileOperations',
    icon: 'fileAudio',
    id: 'audio',
    get label() {
      return m.editor_audio();
    },
    run: (editor) => insertMediaPlaceholder(editor, 'audio'),
    widget: 'media',
  },
  {
    get description() {
      return m.editor_cmd_film();
    },
    group: 'fileOperations',
    icon: 'film',
    id: 'film',
    keywords: ['manim', 'animation', 'video'],
    get label() {
      return m.editor_manim_film();
    },
    // A top-level block, as the quiz and flashcards are.
    run: (editor, dialogs) => {
      if (!insideContainer(editor)) dialogs?.pickFilm(editor);
    },
    widget: 'media',
  },
  {
    get description() {
      return m.editor_cmd_mention();
    },
    focusEditor: false,
    group: 'inlineElements',
    icon: 'at',
    id: 'mention',
    keywords: ['user', '@'],
    get label() {
      return m.editor_mention();
    },
    // Use the trigger path (same as typing `@`). Inserting mention_input via
    // insertEditorNode focuses the editor and immediately blur-cancels to `@`.
    run: (editor) => {
      editor.tf.insertText('@');
    },
  },
  {
    get description() {
      return m.editor_cmd_equation();
    },
    group: 'blockElements',
    icon: 'sigma',
    id: 'equation',
    get label() {
      return m.editor_equation();
    },
    run: (editor) => {
      editor.tf.focus();
      if (displayAfterEmptyItem(editor)) return;
      insertEditorNode(
        editor,
        displayFormula(editor, editor.api.block()?.[0].indent)
      );
    },
    widget: 'math',
  },
  {
    get description() {
      return m.editor_cmd_inline_equation();
    },
    group: 'inlineElements',
    icon: 'sigma',
    id: 'inline-equation',
    get label() {
      return m.editor_inline_equation();
    },
    run: (editor) => insertInlineEquation(editor),
    widget: 'math',
  },
  {
    get description() {
      return m.editor_cmd_toc();
    },
    group: 'blockElements',
    icon: 'list',
    id: 'toc',
    keywords: ['toc', 'outline'],
    get label() {
      return m.toc_title();
    },
    run: (editor) =>
      insertEditorNode(editor, { children: [{ text: '' }], type: KEYS.toc }),
    widget: 'toc',
  },
  {
    get description() {
      return m.editor_cmd_quiz();
    },
    group: 'blockElements',
    icon: 'quiz',
    id: 'quiz',
    get label() {
      return m.editor_quiz();
    },
    run: (editor, dialogs) => {
      if (insideContainer(editor)) return;
      dialogs?.insertStudy(editor, {
        kind: 'quiz',
        questions: [starterQuestion()],
      });
    },
    widget: 'quiz',
  },
  {
    get description() {
      return m.editor_cmd_flashcards();
    },
    group: 'blockElements',
    icon: 'flashcards',
    id: 'flashcards',
    get label() {
      return m.editor_flashcards();
    },
    run: (editor, dialogs) => {
      if (insideContainer(editor)) return;
      // A set holds at least one card; the edit page drops a blank one on save.
      dialogs?.insertStudy(editor, {
        // A real first card, so the new set doesn't look empty (Epo
        // 2026-11-27).
        cards: [
          {
            back: m.editor_sample_card_back(),
            front: m.editor_sample_card_front(),
          },
        ],
        kind: 'flashcards',
      });
    },
    widget: 'flashcards',
  },
  {
    get description() {
      return m.editor_cmd_mermaid();
    },
    group: 'blockElements',
    icon: 'diagram',
    id: 'mermaid',
    keywords: ['diagram', 'flowchart'],
    get label() {
      return m.editor_mermaid();
    },
    run: (editor) => {
      if (insideContainer(editor)) return;
      insertEditorNode(
        editor,
        customBlockNode('mermaid', 'flowchart LR\n  A --> B')
      );
    },
    widget: 'mermaid',
  },
];

EDITOR_COMMANDS.push(
  ...(['chart', 'plot', 'graph'] as const).map(
    (type): EditorCommand => ({
      get description() {
        return visualLabels[type]();
      },
      group: 'blockElements',
      icon: type,
      id: type,
      get label() {
        return visualLabels[type]();
      },
      run: (editor, dialogs) => {
        if (insideContainer(editor)) return;
        const node = (block: NoteVisualBlock) => ({
          block,
          children: [{ text: '' }],
          id: uid(block.type),
          type: block.type,
        });
        const block = newVisualBlock(type);
        // A plot goes in on its dialog's Save; a chart or graph at once,
        // its live dialog opening on it (Epo 2026-11-16, D15), Remove the
        // way out.
        if (block.type === 'plot') {
          dialogs?.openPlot(block, (saved) =>
            insertEditorNode(editor, node(saved))
          );
          return;
        }
        const inserted = node(block);
        openOnMount(inserted.id);
        insertEditorNode(editor, inserted);
      },
    })
  )
);

/** Study blocks and diagrams live at the top level only. With the caret
 * inside a callout, column, table or other container the insert commands do
 * nothing. */
export function insideContainer(editor: NoteEditorInstance): boolean {
  const block = editor.api.block();
  return !!block && block[1].length > 1;
}

export function commandMatches(command: EditorCommand, query: string): boolean {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return true;
  return [command.label, command.description, ...(command.keywords ?? [])].some(
    (value) => value.toLowerCase().includes(normalized)
  );
}
