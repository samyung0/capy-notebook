/* ============================================================
   Shared MarkdownPlugin configuration for the note editor. Enables GFM, math,
   MDX (columns/callouts) and emoji shortcodes, and adds custom rules so the
   embeddable blocks (quiz / flashcards / mermaid / html-embed / table-view) round-trip through the
   existing fenced-code format used by the Go backend and the read-only renderer.
   ============================================================ */
import {
  buildSlateNode,
  convertNodesDeserialize,
  MarkdownPlugin,
  remarkMdx,
} from '@platejs/markdown';
import { KEYS } from 'platejs';
import remarkEmoji from 'remark-emoji';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import {
  type CustomBlockLang,
  customBlockCode,
  customBlockNode,
  HTML_EMBED_LANG,
  isCustomBlockLang,
  tableViewFenceNode,
} from './blocks/shared';
import { TABLE_VIEW_LANG } from './tableView/model';

/* eslint-disable @typescript-eslint/no-explicit-any */
type AnyNode = any;

/** A footnote's label as written (`[^Note]` keeps its case). */
const footnoteLabel = (node: AnyNode): string =>
  String(node.label ?? node.identifier ?? '');

function serializeCustomBlock(lang: string) {
  return (node: AnyNode) => ({
    lang,
    type: 'code',
    value: customBlockCode(node),
  });
}

/** Plate's indent-list rule (`list` in @platejs/markdown 53), ported: an item
 * that opens with display math keeps its marker on an empty line and the
 * formula after it at the item's indent, and a nested list's formula keeps
 * the one marker before it (Epo 2026-12-20). Mirrored in collaboration-rs
 * markdown/rules.rs `list`. */
function listItems(
  list: AnyNode,
  deco: AnyNode,
  options: AnyNode,
  indent: number,
  start: number
): AnyNode[] {
  const { editor } = options;
  const p = editor.getType(KEYS.p);
  const img = editor.getType(KEYS.img);
  const equation = editor.getType(KEYS.equation);
  const items: AnyNode[] = [];
  let listStyleType = editor.getType(list.ordered ? KEYS.ol : KEYS.ul);
  list.children?.forEach((item: AnyNode, index: number) => {
    if (item.type !== 'listItem') return;
    const todo = typeof item.checked === 'boolean';
    if (todo) listStyleType = editor.getType(KEYS.listTodo);
    const [first, ...rest] = item.children ?? [];
    const nodes: AnyNode[] = first
      ? buildSlateNode(first, deco, options)
      : [{ children: [{ text: '' }], type: p }];
    nodes.forEach((node, nodeIndex) => {
      const formula = node.type === equation && {
        children: [{ text: '' }],
        indent,
        texExpression: node.texExpression,
        type: equation,
      };
      if (formula && nodeIndex > 0) {
        items.push(formula);
        return;
      }
      const content = formula ? { children: [{ text: '' }], type: p } : node;
      const itemContent: AnyNode = {
        ...content,
        indent,
        type: content.type === img ? img : p,
      };
      itemContent.listStyleType = listStyleType;
      if (todo) itemContent.checked = item.checked;
      if (list.ordered) {
        itemContent.listStart = start + index;
        if (index === 0 && nodeIndex === 0 && itemContent.listStart > 1)
          itemContent.listRestartPolite = itemContent.listStart;
      }
      items.push(itemContent);
      if (formula) items.push(formula);
    });
    for (const sub of rest) {
      if (sub.type === 'list')
        items.push(
          ...listItems(sub, deco, options, indent + 1, sub.start || 1)
        );
      else
        for (const node of buildSlateNode(sub, deco, options))
          items.push({ ...node, indent: indent + 1 });
    }
  });
  return items;
}

export const noteMarkdownPlugin = MarkdownPlugin.configure({
  options: {
    remarkPlugins: [remarkGfm, remarkMath, remarkMdx, remarkEmoji] as AnyNode,
    rules: {
      chart: { serialize: serializeCustomBlock('chart') },
      // Intercept fenced code: custom block fences become custom void nodes;
      // everything else falls back to the default code_block/code_line shape.
      // Rules are keyed by Plate type: mdast `code` maps to `code_block`,
      // while `code` is the inline code mark.
      code_block: {
        deserialize: (node: AnyNode) => {
          const lang = node.lang ?? undefined;
          // A table view that isn't one a writer may store stays code.
          const tableView =
            lang === TABLE_VIEW_LANG &&
            tableViewFenceNode(String(node.value ?? ''));
          if (tableView) return tableView;
          if (isCustomBlockLang(lang) && lang !== TABLE_VIEW_LANG) {
            return customBlockNode(
              lang as CustomBlockLang,
              String(node.value ?? '')
            );
          }
          const lines = String(node.value ?? '').split('\n');
          return {
            children: lines.map((line: string) => ({
              children: [{ text: line }],
              type: 'code_line',
            })),
            lang,
            type: 'code_block',
          };
        },
      },
      film: { serialize: serializeCustomBlock('film') },
      flashcards: { serialize: serializeCustomBlock('flashcards') },
      // Footnotes become text (Epo 2026-10-14): no block draws them, so a
      // reference is its label in superscript and a definition its blocks,
      // the first led by that label.
      footnoteDefinition: {
        deserialize: (node: AnyNode, deco: AnyNode, options: AnyNode) => {
          const label = { superscript: true, text: footnoteLabel(node) };
          const blocks: AnyNode[] = convertNodesDeserialize(
            node.children,
            deco,
            options
          );
          const [first, ...rest] = blocks;
          if (first?.type === KEYS.p)
            return [
              { ...first, children: [label, { text: ' ' }, ...first.children] },
              ...rest,
            ];
          return [{ children: [label], type: KEYS.p }, ...blocks];
        },
      },
      footnoteReference: {
        deserialize: (node: AnyNode, deco: AnyNode) => ({
          ...deco,
          superscript: true,
          text: footnoteLabel(node),
        }),
      },
      graph: { serialize: serializeCustomBlock('graph') },
      html_embed: { serialize: serializeCustomBlock(HTML_EMBED_LANG) },
      list: {
        deserialize: (node: AnyNode, deco: AnyNode, options: AnyNode) =>
          listItems(node, deco, options, 1, node.start || 1),
      },
      // Export resolves references into inline blocks first
      // (documentAdapters); an unresolved one keeps its fence when pending.
      material_ref: {
        serialize: (node: AnyNode) =>
          node.pending
            ? { lang: node.refKind, type: 'code', value: node.pending }
            : { children: [], type: 'paragraph' },
      },
      mermaid: { serialize: serializeCustomBlock('mermaid') },
      plot: { serialize: serializeCustomBlock('plot') },
      quiz: { serialize: serializeCustomBlock('quiz') },
      table_view: { serialize: serializeCustomBlock(TABLE_VIEW_LANG) },
    } as AnyNode,
  },
});
