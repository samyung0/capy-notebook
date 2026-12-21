/* Markdown fence adapters for the universal Plate material document. */
import YAML from 'yaml';
import { EMBED_CATALOG } from '@/api/embeds.generated';
import type { FlashcardContent, QuizBlock } from '@/features/materials/blocks';
import {
  type CustomMaterialElement,
  type FilmElement,
  type FlashcardsElement,
  filmNode,
  flashcardsElementToCards,
  HTML_EMBED_MAX_BYTES,
  type HtmlEmbedElement,
  htmlBytes,
  htmlEmbedNode,
  MATERIAL_REF_TYPE,
  type MaterialRefElement,
  type MermaidElement,
  materialRefNode,
  mermaidNode,
  type QuestionFigureElement,
  type QuizElement,
  quizElementToBlock,
} from '@/features/materials/document';
import { questionBlockSchema } from '@/features/questions/validation';
import { uid } from '@/lib/id';
import {
  isTableViewBlock,
  TABLE_VIEW_LANG,
  TABLE_VIEW_TYPE,
  type TableViewElement,
} from '../tableView/model';

export const QUIZ_KEY = 'quiz';
export const FLASHCARDS_KEY = 'flashcards';
export const MERMAID_KEY = 'mermaid';
export const MATERIAL_REF_KEY = MATERIAL_REF_TYPE;
/** Fence language of the interactive HTML block (`html_embed` nodes). */
export const HTML_EMBED_LANG = 'html-embed';

/** Every embed's fence language (the embed catalog). */
export const CUSTOM_BLOCK_LANGS = EMBED_CATALOG.embeds.map(
  (embed) => embed.fence.lang
);
export type CustomBlockLang =
  (typeof EMBED_CATALOG.embeds)[number]['fence']['lang'];

export function isCustomBlockLang(lang: unknown): lang is CustomBlockLang {
  return (
    typeof lang === 'string' &&
    (CUSTOM_BLOCK_LANGS as readonly string[]).includes(lang)
  );
}

export type CustomBlockElement =
  | QuizElement
  | QuestionFigureElement
  | FlashcardsElement
  | MermaidElement
  | MaterialRefElement
  | FilmElement
  | HtmlEmbedElement
  | TableViewElement;

/** A table-view fence's node: the block as JSON, kept only when it is one a
 * writer may store (`isTableViewBlock`); null otherwise, so a Markdown import
 * keeps the fence as code. */
export function tableViewFenceNode(code: string): TableViewElement | null {
  let block: unknown;
  try {
    block = JSON.parse(code);
  } catch {
    return null;
  }
  return isTableViewBlock(block)
    ? {
        block,
        children: [{ text: '' }],
        id: uid('block'),
        type: TABLE_VIEW_TYPE,
      }
    : null;
}

/** Node for a fenced block. Quiz and flashcards fences become pending
 * references: a note keeps study blocks in their own material rows, created
 * by the editor once the node mounts. */
export function customBlockNode(
  type: CustomBlockLang,
  code: string
): CustomBlockElement {
  if (type === QUIZ_KEY || type === FLASHCARDS_KEY) {
    const body = code.trim()
      ? code
      : type === QUIZ_KEY
        ? 'questions: []'
        : 'cards: []';
    return materialRefNode('', type, body);
  }
  if (type === 'chart' || type === 'plot' || type === 'graph') {
    const block = questionBlockSchema.parse(JSON.parse(code));
    if (block.type !== type) throw new Error('Invalid figure block.');
    return { block, children: [{ text: '' }], id: uid('block'), type };
  }
  if (type === 'film') {
    const data: unknown = JSON.parse(code);
    if (
      !data ||
      typeof data !== 'object' ||
      !('fileId' in data) ||
      typeof data.fileId !== 'string' ||
      !data.fileId.trim()
    )
      throw new Error('A film needs a fileId.');
    const film = filmNode(data.fileId);
    for (const [key, value] of Object.entries(data)) {
      if (key === 'fileId' || (key === 'type' && value === 'film')) continue;
      if (
        (key === 'hideControls' || key === 'transparent') &&
        typeof value === 'boolean'
      )
        film[key] = value;
      else throw new Error('Invalid film field: ' + key);
    }
    return film;
  }
  if (type === HTML_EMBED_LANG) return htmlEmbedFenceNode(code);
  if (type === MERMAID_KEY) return mermaidNode(code);
  if (type === TABLE_VIEW_LANG) {
    const node = tableViewFenceNode(code);
    if (!node) throw new Error('Invalid table view block.');
    return node;
  }
  throw new Error(`No block reads a ${type} fence.`);
}

/** YAML `caption` and `html`; no fallback. Throws on a fence the block cannot
 * hold, so the agent's converter names the problem. */
function htmlEmbedFenceNode(code: string): HtmlEmbedElement {
  let data: { caption?: unknown; html?: unknown };
  try {
    data = YAML.parse(code) ?? {};
  } catch (error) {
    throw new Error(
      `An html-embed fence is not YAML: ${(error as Error).message.split('\n')[0]}`,
      { cause: error }
    );
  }
  if (typeof data.html !== 'string' || !data.html.trim())
    throw new Error(
      'An html-embed fence needs html: `html: |` with the snippet indented under it.'
    );
  if (data.caption !== undefined && typeof data.caption !== 'string')
    throw new Error('An html-embed caption must be text.');
  const bytes = htmlBytes(data.html);
  if (bytes > HTML_EMBED_MAX_BYTES)
    throw new Error(
      `html-embed html is ${bytes} bytes, over ${HTML_EMBED_MAX_BYTES}.`
    );
  return htmlEmbedNode(data.html, data.caption);
}

export function customBlockCode(element: CustomMaterialElement): string {
  if (
    element.type === 'chart' ||
    element.type === 'plot' ||
    element.type === 'graph' ||
    element.type === TABLE_VIEW_TYPE
  )
    return JSON.stringify(element.block);
  if (element.type === QUIZ_KEY)
    return quizFenceBody(quizElementToBlock(element));
  if (element.type === FLASHCARDS_KEY) {
    return flashcardsFenceBody(flashcardsElementToCards(element));
  }
  if (element.type === MERMAID_KEY) return element.source;
  if (element.type === MATERIAL_REF_KEY) return element.pending ?? '';
  if (element.type === 'film')
    return JSON.stringify({
      fileId: element.fileId,
      hideControls: element.hideControls,
      transparent: element.transparent,
    });
  if (element.type === 'html_embed')
    return YAML.stringify(
      element.caption
        ? { caption: element.caption, html: element.html }
        : { html: element.html }
    );
  return '';
}

/** Serialize quiz form data to a ```quiz fence body (YAML). */
export function quizFenceBody(data: QuizBlock): string {
  const payload: Record<string, unknown> = { questions: data.questions ?? [] };
  return YAML.stringify(payload);
}

/** Serialize flashcards to a ```flashcards fence body (YAML). */
export function flashcardsFenceBody(cards: FlashcardContent[]): string {
  return YAML.stringify({ cards: cards ?? [] });
}
