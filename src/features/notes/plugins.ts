import {
  BlockquoteRules,
  BoldRules,
  CodeRules,
  HeadingRules,
  HighlightRules,
  HorizontalRuleRules,
  ItalicRules,
  MarkComboRules,
  StrikethroughRules,
  SubscriptRules,
  SuperscriptRules,
  UnderlineRules,
} from '@platejs/basic-nodes';
import {
  BlockquotePlugin,
  BoldPlugin,
  CodePlugin,
  H1Plugin,
  H2Plugin,
  H3Plugin,
  H4Plugin,
  H5Plugin,
  H6Plugin,
  HighlightPlugin,
  HorizontalRulePlugin,
  ItalicPlugin,
  KbdPlugin,
  StrikethroughPlugin,
  SubscriptPlugin,
  SuperscriptPlugin,
  UnderlinePlugin,
} from '@platejs/basic-nodes/react';
import {
  FontBackgroundColorPlugin,
  FontColorPlugin,
  FontFamilyPlugin,
  FontSizePlugin,
  TextAlignPlugin,
} from '@platejs/basic-styles/react';
import { CalloutPlugin } from '@platejs/callout/react';
import { CaptionPlugin } from '@platejs/caption/react';
import { CodeBlockRules, toggleCodeBlock } from '@platejs/code-block';
import {
  CodeBlockPlugin,
  CodeLinePlugin,
  CodeSyntaxPlugin,
} from '@platejs/code-block/react';
import { DndPlugin } from '@platejs/dnd';
import { DocxPlugin } from '@platejs/docx';
import { IndentPlugin } from '@platejs/indent/react';
import { JuicePlugin } from '@platejs/juice';
import { ColumnItemPlugin, ColumnPlugin } from '@platejs/layout/react';
import { LinkRules } from '@platejs/link';
import { LinkPlugin } from '@platejs/link/react';
import {
  BulletedListRules,
  isOrderedList,
  OrderedListRules,
  TaskListRules,
} from '@platejs/list';
import {
  ListPlugin,
  useTodoListElement,
  useTodoListElementState,
} from '@platejs/list/react';
import {
  AudioPlugin,
  ImagePlugin,
  PlaceholderPlugin,
} from '@platejs/media/react';
import { MentionInputPlugin, MentionPlugin } from '@platejs/mention/react';
import {
  BlockMenuPlugin,
  BlockSelectionPlugin,
  CursorOverlayPlugin,
} from '@platejs/selection/react';
import { SlashInputPlugin, SlashPlugin } from '@platejs/slash-command/react';
import { getCellTypes } from '@platejs/table';
import {
  TableCellHeaderPlugin,
  TableCellPlugin,
  TablePlugin,
  TableRowPlugin,
} from '@platejs/table/react';
import { TocPlugin } from '@platejs/toc/react';
import { clsx } from 'clsx';
import { common, createLowlight } from 'lowlight';
import {
  createSlatePlugin,
  createTextSubstitutionInputRule,
  ElementApi,
  ExitBreakPlugin,
  KEYS,
  type Path,
  PathApi,
  type SlateEditor,
  type TElement,
  TextApi,
} from 'platejs';
import {
  BlockPlaceholderPlugin,
  createPlatePlugin,
  type PlateEditor,
  type RenderNodeWrapper,
  useEditorPluginOption,
} from 'platejs/react';
import { createElement, useMemo } from 'react';
import { isStyleValue, LIST_INDENT_MAX } from '@/features/materials/document';
import { m } from '@/i18n';
import { ghostTextPlugin } from './ai/ghostTextPlugin';
import { BlockContextMenu, BlockDraggable } from './BlockInteractions';
import {
  BlockSelectionBelowRootNodes,
  EditorCursorOverlay,
} from './BlockSelection';
import { customBlockPlugins } from './blocks/plugins';
import type { EditorCollaborationOptions } from './Collaboration';
import { buildCollaborationPlugins } from './collaborationPlugins';
import {
  EquationPlugin,
  equationRule,
  InlineEquationPlugin,
  inlineEquationRule,
} from './equationPlugins';
import { FormulaCaretPlugin } from './formulaCaret';
import { formulaPastePlugin } from './formulaPaste';
import { LinkFloatingToolbar } from './LinkFloatingToolbar';
import { MediaPlaceholderElement, YouTubeEmbedElement } from './MediaNodes';
import { MentionInputElement } from './MentionInput';
import { noteMarkdownPlugin } from './markdown';
import { navigationFeedbackPlugin } from './navigationFeedback';
import {
  FONT_SIZE_NODE_PROPS,
  INDENT_NODE_PROPS,
  styleMarkNodeProps,
} from './nodeStyles';
import { pastedImagesPlugin } from './pastedImages';
import {
  ChatAnswerPastePlugin,
  NoteParagraphPlugin,
  VoidBlockPastePlugin,
  VscodeMarkdownPastePlugin,
} from './pastePlugins';
import { pendingRefsPlugin } from './pendingRefs';
import { remoteCursorDecorationPlugin } from './RemoteCursors';
import { remoteNormalizationPlugin } from './remoteNormalization';
import { trailingBlockPlugin } from './roomBinding';
import { SlashInputElement } from './SlashInput';
import { stableElementIdsPlugin } from './stableElementIds';
import { mergeTableCellsSafe, sanitizeTableStructure } from './tableStructure';
import { queryHeadings } from './tocHeadings';
import {
  PLACEHOLDER_CLASS,
  trailingHintPlugin,
  useTrailingHint,
} from './trailingHint';
import { VoidBlockBreakPlugin } from './voidBlockBreak';

// Plugin-derived editor types are intentionally wider than Plate's base tuple.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyPlugin = any;

// `common` (~35 languages) instead of `all`: the full highlight.js language set
// is roughly a megabyte of grammars that almost no document uses.
const lowlight = createLowlight(common);
// Code blocks deliberately break out of lists instead of becoming list items.
const listTargets = [...KEYS.heading, KEYS.p, KEYS.blockquote, KEYS.img];
// A display formula pasted inside a list item keeps the item's indent.
const indentTargets = [...listTargets, KEYS.equation];
const listProps = [
  'listStyleType',
  'checked',
  'listStart',
  'listRestart',
  'listRestartPolite',
];
const codeBlockListProps = [...listProps, 'indent'];

function TodoListItem({
  element,
  children,
}: {
  element: TElement & { checked?: boolean };
  children: React.ReactNode;
}) {
  const state = useTodoListElementState({ element });
  const { checkboxProps } = useTodoListElement(state);

  return createElement(
    'div',
    {
      className: 'relative',
    },
    createElement('input', {
      'aria-label': checkboxProps.checked
        ? m.editor_task_incomplete()
        : m.editor_task_complete(),
      checked: checkboxProps.checked,
      className:
        'absolute -left-6 mt-[calc((1lh-1rem)/2)] size-4 cursor-pointer rounded border-line-strong accent-action-accent [font:inherit]',
      contentEditable: false,
      disabled: state.readOnly,
      onChange: (event: React.ChangeEvent<HTMLInputElement>) =>
        checkboxProps.onCheckedChange(event.target.checked),
      onMouseDown: checkboxProps.onMouseDown,
      type: 'checkbox',
    }),
    createElement(
      'div',
      {
        className: checkboxProps.checked
          ? 'min-w-0 text-fg-muted line-through'
          : 'min-w-0',
      },
      children
    )
  );
}

const IndentListKit = [
  IndentPlugin.configure({
    inject: { nodeProps: INDENT_NODE_PROPS, targetPlugins: indentTargets },
    options: { indentMax: LIST_INDENT_MAX, offset: 24 },
  }),
  ListPlugin.configure({
    inject: {
      // Elements only: Plate runs an injecting plugin's query for every text
      // and leaf too, and a list's never matches them.
      isElement: true,
      nodeProps: {
        nodeKey: KEYS.listType,
        query: ({ nodeProps }) => {
          const element = nodeProps.element;
          return (
            Boolean(element?.listStyleType) &&
            !!element &&
            !isOrderedList(element)
          );
        },
        transformProps: ({ props }) => ({
          ...props,
          role: 'listitem',
          style: { ...props.style, display: 'list-item' },
        }),
      },
      targetPlugins: listTargets,
    },
    inputRules: [
      BulletedListRules.markdown({ variant: '-' }),
      BulletedListRules.markdown({ variant: '*' }),
      OrderedListRules.markdown({ variant: '.' }),
      OrderedListRules.markdown({ variant: ')' }),
      TaskListRules.markdown({ checked: false }),
      TaskListRules.markdown({ checked: true }),
    ],
    render: {
      belowNodes: ((props) => {
        if (
          !listTargets.includes(props.element.type) ||
          !props.element.listStyleType
        )
          return;

        if (props.element.listStyleType === KEYS.listTodo) {
          return (nextProps) =>
            createElement(TodoListItem, {
              // biome-ignore lint/correctness/noChildrenProp: This .ts plugin must use createElement instead of JSX.
              children: nextProps.children,
              element: nextProps.element,
            });
        }

        if (!isOrderedList(props.element)) return;

        return (nextProps) => {
          const element = nextProps.element as {
            indent?: number;
            listStart?: number;
            listStyleType?: string;
          };
          return createElement(
            'ol',
            {
              // No margin: the paragraph's list padding spaces items, as for bullets.
              className: 'relative m-0 ml-6 p-0',
              start: element.listStart,
              style: {
                listStyleType: isStyleValue(element.listStyleType)
                  ? element.listStyleType
                  : undefined,
                marginLeft: element.indent
                  ? `${element.indent * 24}px`
                  : undefined,
              },
            },
            createElement('li', null, nextProps.children)
          );
        };
      }) as RenderNodeWrapper,
    },
  }),
];

const ListPropsCleanupPlugin = createSlatePlugin({
  key: 'capy-list-props-cleanup',
}).overrideEditor(({ editor, tf: { normalizeNode } }) => ({
  transforms: {
    normalizeNode([node, path]) {
      // toggleBlock can preserve list props while changing a list paragraph to
      // a code block. Remove them before the list plugin can render markers.
      if (
        'type' in node &&
        node.type === editor.getType(KEYS.codeBlock) &&
        codeBlockListProps.some((key) => key in node)
      ) {
        editor.tf.unsetNodes(codeBlockListProps, { at: path });
        return;
      }
      // A display formula holds indent only, never list props (Epo
      // 2026-12-20).
      if (
        'type' in node &&
        node.type === editor.getType(KEYS.equation) &&
        listProps.some((key) => key in node)
      ) {
        editor.tf.unsetNodes(listProps, { at: path });
        return;
      }

      normalizeNode([node, path]);
    },
  },
}));

const BasicBlocksKit = [
  NoteParagraphPlugin,
  H1Plugin.configure({
    inputRules: [HeadingRules.markdown()],
    rules: { break: { empty: 'reset' } },
    shortcuts: { toggle: { keys: 'mod+alt+1' } },
  }),
  H2Plugin.configure({
    inputRules: [HeadingRules.markdown()],
    rules: { break: { empty: 'reset' } },
    shortcuts: { toggle: { keys: 'mod+alt+2' } },
  }),
  H3Plugin.configure({
    inputRules: [HeadingRules.markdown()],
    rules: { break: { empty: 'reset' } },
    shortcuts: { toggle: { keys: 'mod+alt+3' } },
  }),
  H4Plugin.configure({ inputRules: [HeadingRules.markdown()] }),
  H5Plugin.configure({ inputRules: [HeadingRules.markdown()] }),
  H6Plugin.configure({ inputRules: [HeadingRules.markdown()] }),
  BlockquotePlugin.configure({
    inputRules: [BlockquoteRules.markdown()],
    shortcuts: { toggle: { keys: 'mod+shift+period' } },
  }),
  HorizontalRulePlugin.configure({
    inputRules: [
      HorizontalRuleRules.markdown({ variant: '-' }),
      HorizontalRuleRules.markdown({ variant: '_' }),
    ],
  }),
];

const BasicMarksKit = [
  BoldPlugin.configure({
    inputRules: [
      BoldRules.markdown({ variant: '*' }),
      BoldRules.markdown({ variant: '_' }),
      MarkComboRules.markdown({ variant: 'boldItalic' }),
      MarkComboRules.markdown({ variant: 'boldUnderline' }),
      MarkComboRules.markdown({ variant: 'boldItalicUnderline' }),
      MarkComboRules.markdown({ variant: 'italicUnderline' }),
    ],
  }),
  ItalicPlugin.configure({
    inputRules: [
      ItalicRules.markdown({ variant: '*' }),
      ItalicRules.markdown({ variant: '_' }),
    ],
  }),
  UnderlinePlugin.configure({ inputRules: [UnderlineRules.markdown()] }),
  CodePlugin.configure({
    inputRules: [CodeRules.markdown()],
    shortcuts: { toggle: { keys: 'mod+e' } },
  }),
  StrikethroughPlugin.configure({
    inputRules: [StrikethroughRules.markdown()],
    shortcuts: { toggle: { keys: 'mod+shift+x' } },
  }),
  SubscriptPlugin.configure({
    inputRules: [SubscriptRules.markdown()],
    shortcuts: { toggle: { keys: 'mod+comma' } },
  }),
  SuperscriptPlugin.configure({
    inputRules: [SuperscriptRules.markdown()],
    shortcuts: { toggle: { keys: 'mod+period' } },
  }),
  HighlightPlugin.configure({
    inputRules: [
      HighlightRules.markdown({ variant: '==' }),
      HighlightRules.markdown({ variant: '≡' }),
    ],
    shortcuts: { toggle: { keys: 'mod+shift+h' } },
  }),
  KbdPlugin,
];

const AutoformatPlugin = createSlatePlugin({
  inputRules: [
    createTextSubstitutionInputRule({
      enabled: ({ editor }) =>
        !editor.api.some({ match: { type: editor.getType(KEYS.codeBlock) } }),
      patterns: [
        { format: '→', match: '->' },
        { format: '←', match: '<-' },
        { format: '⇒', match: '=>' },
        { format: '≥', match: '>=' },
        { format: '≤', match: '<=' },
        { format: '≠', match: '!=' },
        { format: '≈', match: '~=' },
        { format: '½', match: '1/2' },
        { format: '⅓', match: '1/3' },
        { format: '¼', match: '1/4' },
        { format: '™', match: ['(tm)', '(TM)'] },
        { format: '®', match: ['(r)', '(R)'] },
        { format: '©', match: ['(c)', '(C)'] },
        { format: '±', match: '+-' },
        { format: ['“', '”'], match: '"' },
        { format: ['‘', '’'], match: "'" },
        { format: '²', match: '^2' },
        { format: '³', match: '^3' },
        { format: '₁', match: '~1' },
        { format: '₂', match: '~2' },
      ],
    }),
  ],
  key: 'capy-autoformat',
});

function createSaveShortcutPlugin(onSave: () => void) {
  return createPlatePlugin({
    key: 'capy-save-shortcut',
    shortcuts: {
      save: {
        handler: ({ event }) => {
          event.preventDefault();
          onSave();
          return true;
        },
        keys: 'mod+s',
      },
    },
  });
}

const SlashKit = [
  SlashPlugin.configure({
    options: {
      triggerQuery: (editor: SlateEditor) =>
        !editor.api.some({ match: { type: editor.getType(KEYS.codeBlock) } }),
    },
  }),
  SlashInputPlugin.withComponent(SlashInputElement),
];

/** Plate's largest size, as no limit: see MediaKit's uploadConfig. */
const NO_LIMIT = '1024GB';

const MediaKit = [
  // Pasted image files and URLs go through pastedImagesPlugin's asset path
  // instead: no URL-only image node is ever made.
  ImagePlugin.configure({
    options: { disableEmbedInsert: true, disableUploadInsert: true },
  }),
  createPlatePlugin({
    key: 'video',
    node: { isElement: true, isVoid: true, type: 'video' },
  }).withComponent(YouTubeEmbedElement),
  AudioPlugin,
  PlaceholderPlugin.configure({
    options: {
      disableEmptyPlaceholder: true,
      // Every dropped or pasted file gets a placeholder, which uploads an
      // image or audio file or says why it can't (MediaPlaceholderElement):
      // any other file gets an image placeholder, which refuses it. Plate's
      // per-type size and count checks would drop a file silently, so they
      // are off: the server holds the payer's caps, and an image over its cap
      // is shrunk first.
      uploadConfig: {
        audio: { maxFileSize: NO_LIMIT, mediaType: KEYS.audio },
        blob: { maxFileSize: NO_LIMIT, mediaType: KEYS.img },
        image: { maxFileSize: NO_LIMIT, mediaType: KEYS.img },
      },
    },
    render: { node: MediaPlaceholderElement },
  }),
  CaptionPlugin.configure({
    options: {
      query: { allow: [KEYS.img, KEYS.video, KEYS.audio] },
    },
  }),
];

/**
 * BlockSelectionPlugin's node props (`useBlockSelectable`), read from the
 * element's own props: Plate's hook looks the element, its path and the
 * editor up in their stores, which subscribes every block to them. The same
 * props, memoized on the same inputs: a selectable block gets
 * `slate-selectable` and the block context menu.
 *
 * Plate's fast element render passes node props no path: the path is looked
 * up then, only there. Plate renders an element that way when it has no
 * component and no plugin wraps blocks (`aboveNodes`, `belowRootNodes`); the
 * note's drag handles and selection overlay do, so today it never does.
 */
function useSelectableProps({
  editor,
  element,
  path,
}: {
  editor: SlateEditor;
  element: TElement;
  path?: Path;
}) {
  const at = path ?? editor.api.findPath(element);
  return useMemo(
    () =>
      at &&
      editor
        .getApi(BlockSelectionPlugin)
        .blockSelection.isSelectable(element, at)
        ? {
            className: 'slate-selectable',
            onContextMenu: (event: React.MouseEvent<HTMLDivElement>) =>
              editor
                .getApi(BlockSelectionPlugin)
                .blockSelection.addOnContextMenu({ element, event }),
          }
        : {},
    [editor, element, at]
  );
}

function buildBlockInteractionKit(allowExternalAssets: boolean) {
  return [
    BlockSelectionPlugin.configure(({ editor }) => ({
      inject: {
        nodeProps: {
          // A block's props carry its element, and its path unless Plate
          // renders it the fast way; Plate's options type, shared with
          // texts, has neither for sure.
          transformProps: (props) =>
            useSelectableProps(
              props as typeof props & { element: TElement; path?: Path }
            ),
        },
      },
      options: {
        enableContextMenu: true,
        // Nested structures keep normal text selection; their top-level
        // ancestors (table, column_group, code_block) are block-selectable.
        isSelectable: (element, path) =>
          ![
            editor.getType(KEYS.column),
            editor.getType(KEYS.codeLine),
            editor.getType(KEYS.td),
          ].includes(element.type) &&
          !(
            path.length === 1 &&
            path[0] === editor.children.length - 1 &&
            editor.api.isEmpty(element)
          ),
      },
      render: { belowRootNodes: BlockSelectionBelowRootNodes as AnyPlugin },
    })),
    BlockMenuPlugin.configure({ render: { aboveEditable: BlockContextMenu } }),
    DndPlugin.configure({
      options: {
        enableScroller: true,
        onDropFiles: ({ dragItem, editor, target }) => {
          if (!allowExternalAssets) return;
          return editor
            .getTransforms(PlaceholderPlugin)
            .insert.media(dragItem.files, {
              at: target,
              nextBlock: false,
            });
        },
      },
      // NoteEditor holds the DndProvider for every editor it mounts: two
      // providers (a paused editor and the next one) set up two HTML5
      // backends, which react-dnd refuses.
      render: { aboveNodes: BlockDraggable },
    }),
  ];
}

/** Plugins needed by both interactive and static universal document surfaces. */
export const MaterialKit: AnyPlugin[] = [
  ...BasicBlocksKit,
  ...BasicMarksKit,
  ...IndentListKit,
  LinkPlugin.configure({
    inputRules: [
      LinkRules.markdown(),
      LinkRules.autolink({ variant: 'paste' }),
      LinkRules.autolink({ variant: 'space' }),
      LinkRules.autolink({ variant: 'break' }),
    ],
    render: {
      afterEditable: () => createElement(LinkFloatingToolbar),
    },
  }),
  CodeBlockPlugin.configure({
    inputRules: [CodeBlockRules.markdown({ on: 'match' })],
    options: { lowlight },
    shortcuts: {
      toggle: {
        handler: ({ editor }) => {
          toggleCodeBlock(editor);
          return true;
        },
        keys: 'mod+alt+8',
      },
    },
  }),
  CodeLinePlugin,
  CodeSyntaxPlugin,
  ListPropsCleanupPlugin,
  // Before the formula paste, which then indents what goes in after a
  // selected block too.
  VoidBlockPastePlugin,
  formulaPastePlugin('note'),
  VscodeMarkdownPastePlugin,
  ChatAnswerPastePlugin,
  VoidBlockBreakPlugin,
  TablePlugin.configure({ options: { minColumnWidth: 48 } })
    .extendEditorTransforms(({ editor }) => ({
      table: {
        merge: () => {
          mergeTableCellsSafe(editor);
        },
      },
    }))
    .overrideEditor(({ editor, tf: { normalizeNode } }) => ({
      transforms: {
        normalizeNode(entry) {
          const [node, path] = entry;
          if (
            ElementApi.isElement(node) &&
            node.type === editor.getType(KEYS.tr)
          ) {
            const cellTypes = new Set(getCellTypes(editor));
            const hasStrayText = node.children.some((child) =>
              TextApi.isText(child)
            );
            const hasCell = node.children.some(
              (child) =>
                ElementApi.isElement(child) && cellTypes.has(child.type)
            );
            if (hasStrayText || !hasCell) {
              sanitizeTableStructure(editor, PathApi.parent(path));
              return;
            }
          }
          normalizeNode(entry);
        },
      },
    })),
  TableRowPlugin,
  TableCellPlugin,
  TableCellHeaderPlugin,
  TocPlugin.configure({ options: { queryHeading: queryHeadings } }),
  ...MediaKit,
  CalloutPlugin,
  ColumnPlugin,
  ColumnItemPlugin,
  InlineEquationPlugin.configure({ inputRules: [inlineEquationRule] }),
  EquationPlugin.configure({ inputRules: [equationRule] }),
  FormulaCaretPlugin,
  MentionPlugin.configure({
    options: { triggerPreviousCharPattern: /^$|^[\s"']$/ },
  }),
  MentionInputPlugin.withComponent(MentionInputElement),
  // Text marks: an element carrying one is refused, and none is drawn.
  FontColorPlugin.configure({
    inject: { isLeaf: true, nodeProps: styleMarkNodeProps('color') },
  }),
  FontBackgroundColorPlugin.configure({
    inject: { isLeaf: true, nodeProps: styleMarkNodeProps('backgroundColor') },
  }),
  FontSizePlugin.configure({
    inject: { isLeaf: true, nodeProps: FONT_SIZE_NODE_PROPS },
  }),
  FontFamilyPlugin.configure({
    inject: { isLeaf: true, nodeProps: styleMarkNodeProps('fontFamily') },
  }),
  TextAlignPlugin.configure({
    inject: {
      nodeProps: {
        defaultNodeValue: 'start',
        nodeKey: 'align',
        styleKey: 'textAlign',
        validNodeValues: ['start', 'left', 'center', 'right', 'end', 'justify'],
      },
      targetPlugins: [...KEYS.heading, KEYS.p, KEYS.img],
    },
  }),
  ...customBlockPlugins,
  DocxPlugin,
  JuicePlugin,
  noteMarkdownPlugin,
];

export interface BuildPluginsOptions extends EditorCollaborationOptions {
  allowExternalAssets: boolean;
  onSave: () => void;
  workspaceId: string;
}
/** Full playground registry. Preferences filter commands only; no document
 * parser or renderer plugin is ever unloaded. */
export function buildPlugins(options: BuildPluginsOptions): AnyPlugin[] {
  return [
    CursorOverlayPlugin.configure({
      render: { afterEditable: EditorCursorOverlay },
    }),
    // Ghost text calls the server, so it rides the external-assets gate; the
    // user's note AI switch turns it on at runtime (GhostTextSync).
    ...(options.allowExternalAssets
      ? [ghostTextPlugin(options.workspaceId)]
      : []),
    navigationFeedbackPlugin,
    stableElementIdsPlugin,
    remoteNormalizationPlugin,
    remoteCursorDecorationPlugin,
    ...MaterialKit,
    // Before the pasted images' override, which wraps it and so replaces a
    // fragment's URL images first.
    pendingRefsPlugin,
    pastedImagesPlugin(options.allowExternalAssets),
    ...buildCollaborationPlugins(options),
    ...SlashKit,
    AutoformatPlugin,
    createSaveShortcutPlugin(options.onSave),
    ...buildBlockInteractionKit(options.allowExternalAssets),
    ExitBreakPlugin.configure({
      shortcuts: {
        insert: { keys: 'mod+enter' },
        insertBefore: { keys: 'mod+shift+enter' },
      },
    }),
    trailingBlockPlugin,
    trailingHintPlugin,
    BlockPlaceholderPlugin.configure({
      inject: {
        nodeProps: {
          // Plate's, read through the editor rendering the block, with the
          // trailing hint's props (trailingHint.ts) in the same pass. Merged
          // as Plate merged the two plugins' props: classes in that order
          // (clsx, as Plate's), the block placeholder's text over the hint's.
          transformProps: (props) => {
            const editor = props.editor as PlateEditor;
            // A block's: only blocks reach it (isBlock).
            const element = props.element as TElement;
            const hint = useTrailingHint(editor, element);
            const placeholder = useEditorPluginOption(
              editor,
              props.plugin,
              'placeholder',
              element
            );
            if (!placeholder) return hint;
            const className = props.getOption('className');
            return {
              className: hint ? clsx(hint.className, className) : className,
              placeholder,
            };
          },
        },
      },
      options: {
        className: PLACEHOLDER_CLASS,
        placeholders: { [KEYS.p]: m.editor_placeholder() },
        query: ({ path }) => path.length === 1,
      },
    }),
  ];
}
