/* Static (read-only) note document components. Rendered by PlateStatic without
 * a Plate store: no Plate hooks, no editor transforms, no edit affordances.
 * Styling is shared with the editable components via nodeStyles. */

import {
  type Descendant,
  KEYS,
  NodeApi,
  type Path,
  type TTableElement,
} from 'platejs';
import {
  SlateElement,
  type SlateElementProps,
  SlateLeaf,
  type SlateLeafProps,
} from 'platejs/static';
import {
  type CSSProperties,
  createContext,
  lazy,
  Suspense,
  useContext,
} from 'react';
import { Button } from '@/components/ui/Button';
import { ToolbarButton } from '@/components/ui/ToolbarButton';
import { FilmPlaceholder } from '@/features/films/FilmPlaceholder';
import { CalloutIcon } from '@/features/notes/CalloutIcon';
import { EditorIcon } from '@/features/notes/EditorIcon';
import {
  BLOCKQUOTE_CLASS,
  BOLD_MARK_CLASS,
  CALLOUT_CLASS,
  CODE_BLOCK_CLASS,
  CODE_LINE_CLASS,
  CODE_MARK_CLASS,
  COLUMN_CLASS,
  COLUMN_GROUP_CLASS,
  EQUATION_BLOCK_CLASS,
  FLASHCARD_BACK_CLASS,
  FLASHCARD_CLASS,
  FLASHCARD_FRONT_CLASS,
  HEADING_CLASS,
  HIGHLIGHT_MARK_CLASS,
  HR_CLASS,
  ITALIC_MARK_CLASS,
  KBD_MARK_CLASS,
  LI_CLASS,
  LINK_CLASS,
  MENTION_AT_CLASS,
  MENTION_CLASS,
  MERMAID_CAPTION_CLASS,
  OL_CLASS,
  PARAGRAPH_CLASS,
  QUIZ_REVIEW_QUESTION_CLASS,
  STUDY_BLOCK_LIST_CLASS,
  TABLE_CLASS,
  TABLE_WRAP_CLASS,
  TD_CLASS,
  TH_CLASS,
  TOC_BOX_CLASS,
  TOC_EMPTY_CLASS,
  tocItemProps,
  UL_CLASS,
} from '@/features/notes/nodeStyles';
import {
  CALLOUT_CONTAINER_CLASS,
  CALLOUT_VARIANT_CLASS,
  getCodeBlockLanguageLabel,
  normalizeCalloutVariant,
} from '@/features/notes/richBlockConfig';
import type { TableViewElement as TableViewNode } from '@/features/notes/tableView/model';
import { TableViewTable } from '@/features/notes/tableView/TableViewTable';
import { QuestionView } from '@/features/questions/QuestionView';
import { m } from '@/i18n';
import { cn } from '@/lib/cn';

import type {
  FilmElement as FilmNode,
  FlashcardElement as FlashcardNode,
  HtmlEmbedElement as HtmlEmbedNode,
  MaterialRefElement as MaterialRefNode,
  MermaidElement as MermaidNode,
  QuestionFigureElement,
  QuizQuestionElement as QuizQuestionNode,
} from './document';
import {
  isColumnWidth,
  mediaWidth,
  quizQuestionElementToQuestion,
} from './document';
import { EmbedLoading } from './embeds/EmbedView';
import { Island, PublicPageContext, StaticMathContext } from './Island';
import { StandaloneMaterialTitle } from './MaterialRenderContext';
import { MathPreview } from './MathPreview';
import type { MediaAssetNode } from './MediaAssetView';
import { MediaFrame } from './MediaFrame';
import { scrollToTocHeading } from './scrollToTocHeading';
import {
  EmbedSlot,
  FigureView,
  HtmlEmbedView,
  MermaidView,
  StaticFilm,
  StaticMediaAsset,
} from './staticViews';
import { tableColumnWidths } from './tableColumns';
import { YouTubeEmbed, type YouTubeNode } from './YouTubeEmbed';
import { youtubeWatchUrl } from './youtubeUrl';

/* ------------------------------------------------------------- helpers */

function element(
  as: keyof HTMLElementTagNameMap | undefined,
  className?: string
) {
  return function StaticEl(props: SlateElementProps) {
    return (
      <SlateElement {...props} as={as} className={className}>
        {props.children}
      </SlateElement>
    );
  };
}

function mark(as: keyof HTMLElementTagNameMap, className?: string) {
  return function StaticMark(props: SlateLeafProps) {
    return (
      <SlateLeaf {...props} as={as} className={className}>
        {props.children}
      </SlateLeaf>
    );
  };
}

/* ------------------------------------------------------------- elements */

function Hr(props: SlateElementProps) {
  return (
    <SlateElement {...props}>
      <div className="py-6">
        <hr className={HR_CLASS} />
      </div>
      {props.children}
    </SlateElement>
  );
}

function CodeBlock(props: SlateElementProps) {
  const language = (props.element as { lang?: unknown }).lang;
  return (
    <SlateElement
      {...props}
      as="pre"
      className={cn(
        CODE_BLOCK_CLASS,
        !(typeof language === 'string' && language) && 'pt-3 sm:pt-3'
      )}
    >
      {typeof language === 'string' && language && (
        <span className="absolute top-2 right-2 font-sans text-[11px] text-fg-muted">
          {getCodeBlockLanguageLabel(language)}
        </span>
      )}
      {props.children}
    </SlateElement>
  );
}

function LinkElement(props: SlateElementProps) {
  return (
    <SlateElement
      {...props}
      as="a"
      attributes={
        {
          ...props.attributes,
          rel: 'noopener noreferrer',
          target: '_blank',
        } as SlateElementProps['attributes']
      }
      className={LINK_CLASS}
    >
      {props.children}
    </SlateElement>
  );
}

function Table(props: SlateElementProps) {
  const colSizes = tableColumnWidths(props.element as TTableElement);

  return (
    <SlateElement {...props} className={TABLE_WRAP_CLASS}>
      <table
        className={cn(TABLE_CLASS, 'table-fixed')}
        style={{ width: colSizes.reduce((total, width) => total + width, 0) }}
      >
        <colgroup>
          {colSizes.map((width, index) => (
            <col key={index} style={{ width }} />
          ))}
        </colgroup>
        <tbody>{props.children}</tbody>
      </table>
    </SlateElement>
  );
}

function Column(props: SlateElementProps) {
  const width = (props.element as { width?: unknown }).width;
  return (
    <SlateElement
      {...props}
      className={COLUMN_CLASS}
      style={
        isColumnWidth(width)
          ? ({ '--column-width': width } as CSSProperties)
          : undefined
      }
    >
      {props.children}
    </SlateElement>
  );
}

function Callout(props: SlateElementProps) {
  const variant = normalizeCalloutVariant(
    (props.element as { variant?: unknown }).variant
  );
  return (
    <SlateElement
      {...props}
      className={cn(
        CALLOUT_CLASS,
        CALLOUT_CONTAINER_CLASS,
        CALLOUT_VARIANT_CLASS[variant]
      )}
      data-callout-variant={variant}
    >
      <CalloutIcon variant={variant} />
      <div className="min-w-0 flex-1 text-fg">{props.children}</div>
    </SlateElement>
  );
}

export const HeadingAnchorContext = createContext<ReadonlyMap<
  unknown,
  string
> | null>(null);
function heading(as: 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6') {
  return function Heading(props: SlateElementProps) {
    const id = useContext(HeadingAnchorContext)?.get(props.element.id);
    return (
      <SlateElement
        {...props}
        as={as}
        attributes={
          { ...props.attributes, id } as SlateElementProps['attributes']
        }
        className={HEADING_CLASS[as]}
      >
        {props.children}
      </SlateElement>
    );
  };
}

/** The whole note's blocks when the editor holds only some of them: a shared
 * note streams its blocks in slices (src/share/server.tsx), and its table of
 * contents still lists every heading. */
export const TocSourceContext = createContext<Descendant[] | null>(null);

/* toc — scrolls the preview instead of moving an editor selection */
function Toc(props: SlateElementProps) {
  const source = useContext(TocSourceContext) ?? props.editor.children;
  const headings = source.filter((node) =>
    KEYS.heading.includes(node.type as (typeof KEYS.heading)[number])
  );
  return (
    <SlateElement {...props} className={TOC_BOX_CLASS}>
      <div>
        {headings.length ? (
          <nav aria-label={m.toc_title()} className="flex flex-col gap-0">
            {headings.map((node, order) => (
              <Button
                {...tocItemProps(node.type as string)}
                data-toc-order={order}
                key={(node.id as string | undefined) ?? order}
                onClick={(event) =>
                  scrollToTocHeading(event.currentTarget, order)
                }
                size="xs"
                type="button"
                variant="ghost-hover"
              >
                {NodeApi.string(node)}
              </Button>
            ))}
          </nav>
        ) : (
          <p className={TOC_EMPTY_CLASS}>{m.toc_empty()}</p>
        )}
      </div>
      {props.children}
    </SlateElement>
  );
}

function Mention(props: SlateElementProps) {
  const mention = props.element as { key?: string; value?: string };
  const value = String(mention.value ?? mention.key ?? '');
  return (
    <SlateElement {...props} as="span" className={MENTION_CLASS}>
      <span>
        <span className={MENTION_AT_CLASS}>@</span>
        {value}
      </span>
      {props.children}
    </SlateElement>
  );
}

/** MathLive's static markup: MathPreview's in the browser, the server's on
 * shared pages (StaticMathContext). */
function Equation({ displayMode, tex }: { displayMode: boolean; tex: string }) {
  const toMarkup = useContext(StaticMathContext);
  if (!toMarkup) return <MathPreview displayMode={displayMode} tex={tex} />;
  // MathLive's own markup for the stored LaTeX, which it escapes.
  return (
    <span
      dangerouslySetInnerHTML={{ __html: toMarkup(tex, displayMode) }}
      data-display={displayMode || undefined}
      data-tex={tex}
      role="math"
    />
  );
}

function BlockEquation(props: SlateElementProps) {
  const tex = String(
    (props.element as { texExpression?: string }).texExpression ?? ''
  );
  return (
    <SlateElement {...props}>
      {/* A shared page's static markup scrolls in this box, so it fades too. */}
      <div className={cn(EQUATION_BLOCK_CLASS, 'scroll-fade-x')}>
        <Equation displayMode tex={tex} />
      </div>
      {props.children}
    </SlateElement>
  );
}

function InlineEquation(props: SlateElementProps) {
  const tex = String(
    (props.element as { texExpression?: string }).texExpression ?? ''
  );
  return (
    <SlateElement {...props} as="span">
      <Equation displayMode={false} tex={tex} />
      {props.children}
    </SlateElement>
  );
}

function CodeSyntax(props: SlateLeafProps) {
  const tokenClassName = props.leaf.className as string | undefined;

  return (
    <SlateLeaf {...props} as="span" className={tokenClassName}>
      {props.children}
    </SlateLeaf>
  );
}

function MediaAssetElement(props: SlateElementProps) {
  const element = props.element as unknown as MediaAssetNode;
  return (
    <SlateElement {...props} className="my-3">
      <Island name="media" props={{ element }}>
        <StaticMediaAsset element={element} />
      </Island>
      {props.children}
    </SlateElement>
  );
}

function YouTubeElement(props: SlateElementProps) {
  const element = props.element as unknown as YouTubeNode;
  return (
    <SlateElement {...props} className="my-3">
      <div contentEditable={false}>
        {element.videoId ? (
          <MediaFrame
            fill
            toolbar={
              <ToolbarButton asChild label={m.youtube_open()} tooltipSide="top">
                <a
                  href={youtubeWatchUrl(element.videoId)}
                  rel="noreferrer"
                  target="_blank"
                >
                  <EditorIcon name="externalLink" />
                </a>
              </ToolbarButton>
            }
            width={mediaWidth(element.width)}
          >
            <YouTubeEmbed videoId={element.videoId} />
          </MediaFrame>
        ) : (
          <p className="rounded-card border border-solid-error/30 p-3 text-sm text-solid-error">
            {m.youtube_missing_id()}
          </p>
        )}
      </div>
      {props.children}
    </SlateElement>
  );
}

/* ------------------------------------------------------------- study blocks */

function QuizElement(props: SlateElementProps) {
  return (
    <SlateElement {...props} className={STUDY_BLOCK_LIST_CLASS}>
      <StandaloneMaterialTitle kinds="quiz" />
      {props.children}
    </SlateElement>
  );
}

function FlashcardsElement(props: SlateElementProps) {
  return (
    <SlateElement {...props} className={cn(STUDY_BLOCK_LIST_CLASS, 'gap-2')}>
      <StandaloneMaterialTitle kinds="flashcards" />
      {props.children}
    </SlateElement>
  );
}

function MaterialRefElement(props: SlateElementProps) {
  const { materialId, refKind } = props.element as unknown as MaterialRefNode;
  return (
    <SlateElement {...props} className="my-4">
      <div contentEditable={false}>
        {materialId ? (
          <Island name="embed" props={{ materialId, refKind }}>
            <EmbedSlot materialId={materialId} refKind={refKind} />
          </Island>
        ) : (
          <EmbedLoading />
        )}
      </div>
      {props.children}
    </SlateElement>
  );
}

// Only the app's viewer uses the signed-in file hooks.
const FilmEmbed = lazy(() =>
  import('@/features/films/FilmEmbed').then((mod) => ({
    default: mod.FilmEmbed,
  }))
);

function FilmElement(props: SlateElementProps) {
  const { fileId, width, hideControls, transparent } =
    props.element as unknown as FilmNode;
  const shared = useContext(PublicPageContext);
  return (
    <SlateElement {...props} className="my-4">
      <div contentEditable={false}>
        {shared ? (
          <Island
            name="film"
            props={{ fileId, hideControls, transparent, width }}
          >
            <StaticFilm
              fileId={fileId}
              hideControls={hideControls}
              width={width}
            />
          </Island>
        ) : (
          <Suspense
            fallback={
              <MediaFrame fill interactive width={mediaWidth(width)}>
                <FilmPlaceholder hideControls={hideControls} />
              </MediaFrame>
            }
          >
            <FilmEmbed
              fileId={fileId}
              hideControls={hideControls}
              key={fileId}
              transparent={transparent}
              width={width}
            />
          </Suspense>
        )}
      </div>
      {props.children}
    </SlateElement>
  );
}

function MermaidElement(props: SlateElementProps) {
  const { source, theme, width } = props.element as unknown as MermaidNode;
  const caption = NodeApi.string(props.element);
  return (
    <SlateElement {...props} className="my-3 border border-transparent">
      <StandaloneMaterialTitle kinds={['mindmap', 'diagram']} />
      <Island name="mermaid" props={{ caption, source, theme, width }}>
        <MermaidView
          caption={caption}
          source={source}
          theme={theme}
          width={width}
        />
      </Island>
      {props.children}
    </SlateElement>
  );
}

function HtmlEmbedElement(props: SlateElementProps) {
  const { caption, html, id } = props.element as unknown as HtmlEmbedNode;
  return (
    <SlateElement {...props} className="my-3">
      <div contentEditable={false}>
        <Island name="html" props={{ caption, html, id }}>
          <HtmlEmbedView caption={caption} html={html} id={id} />
        </Island>
      </div>
      {props.children}
    </SlateElement>
  );
}

function QuestionFigure(props: SlateElementProps) {
  const { block, width } = props.element as unknown as QuestionFigureElement;
  return (
    <SlateElement {...props} className="my-3">
      <div contentEditable={false}>
        <Island name="figure" props={{ block, width }}>
          <FigureView block={block} width={width} />
        </Island>
      </div>
      {props.children}
    </SlateElement>
  );
}

/** A table view: its first view as a table, drawn on the server too (no
 * island: it needs no browser). */
function TableViewElement(props: SlateElementProps) {
  const { block } = props.element as unknown as TableViewNode;
  return (
    <SlateElement {...props} className="my-3">
      <div contentEditable={false}>
        <TableViewTable block={block} />
      </div>
      {props.children}
    </SlateElement>
  );
}

function QuizQuestionElement(props: SlateElementProps) {
  const node = props.element as unknown as QuizQuestionNode;
  const path = (props as { path?: Path }).path;
  const index = path?.[path.length - 1];
  return (
    <SlateElement {...props} className={QUIZ_REVIEW_QUESTION_CLASS}>
      <QuestionView
        question={quizQuestionElementToQuestion(node)}
        questionNumber={index == null ? undefined : index + 1}
        review
      />
    </SlateElement>
  );
}

function FlashcardElement(props: SlateElementProps) {
  const element = props.element as unknown as FlashcardNode;
  return (
    <SlateElement
      {...props}
      className={FLASHCARD_CLASS}
      data-card-id={element.id}
    >
      {props.children}
    </SlateElement>
  );
}

/* ------------------------------------------------------------- components map */

export const staticNoteComponents = {
  a: LinkElement,
  audio: MediaAssetElement,
  blockquote: element('blockquote', BLOCKQUOTE_CLASS),
  /* marks */
  bold: mark('strong', BOLD_MARK_CLASS),
  callout: Callout,
  chart: QuestionFigure,
  code: mark('code', CODE_MARK_CLASS),
  code_block: CodeBlock,
  code_line: element(undefined, CODE_LINE_CLASS),
  code_syntax: CodeSyntax,
  column: Column,
  column_group: element('div', COLUMN_GROUP_CLASS),
  equation: BlockEquation,
  film: FilmElement,
  flashcard: FlashcardElement,
  flashcard_back: element('p', FLASHCARD_BACK_CLASS),
  flashcard_front: element('p', FLASHCARD_FRONT_CLASS),
  flashcards: FlashcardsElement,
  graph: QuestionFigure,
  h1: heading('h1'),
  h2: heading('h2'),
  h3: heading('h3'),
  h4: heading('h4'),
  h5: heading('h5'),
  h6: heading('h6'),
  highlight: mark('mark', HIGHLIGHT_MARK_CLASS),
  hr: Hr,
  html_embed: HtmlEmbedElement,
  img: MediaAssetElement,
  inline_equation: InlineEquation,
  italic: mark('em', ITALIC_MARK_CLASS),
  kbd: mark('kbd', KBD_MARK_CLASS),
  li: element('li', LI_CLASS),
  lic: element('span'),
  material_ref: MaterialRefElement,
  mention: Mention,
  mermaid: MermaidElement,
  mermaid_caption: element('p', MERMAID_CAPTION_CLASS),
  ol: element('ol', OL_CLASS),
  // Match editable Paragraph: default to div so indent-list belowNodes can
  // inject <ol>/<div> without nesting block elements inside <p>.
  p: element('div', PARAGRAPH_CLASS),
  plot: QuestionFigure,
  /* study blocks */
  quiz: QuizElement,
  quiz_question: QuizQuestionElement,
  strikethrough: mark('s'),
  subscript: mark('sub'),
  superscript: mark('sup'),
  table: Table,
  table_view: TableViewElement,
  td: element('td', TD_CLASS),
  th: element('th', TH_CLASS),
  toc: Toc,
  tr: element('tr'),
  ul: element('ul', UL_CLASS),
  underline: mark('u'),
  video: YouTubeElement,
} as const;
