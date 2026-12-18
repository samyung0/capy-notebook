import { type ReactNode, useMemo } from 'react';
import { anonymousNoteAssetUrl, anonymousNoteFilm } from '@/api/anonymous';
import type { AnonymousNote } from '@/api/types';
import { PublicByline } from '@/components/app/PublicHeader';
import { PublicFilmContext } from '@/features/films/publicFilm';
import {
  type MaterialDocument,
  type MaterialValue,
  parseMaterialDocument,
} from '@/features/materials/document';
import { EmbedViewContext } from '@/features/materials/embeds/EmbedView';
import {
  PublicPageContext,
  StaticMathContext,
} from '@/features/materials/Island';
import { MaterialAttributionFooter } from '@/features/materials/MaterialAttributionFooter';
import { MaterialPreview } from '@/features/materials/MaterialPreview';
import { AssetUrlContext } from '@/features/materials/MediaAssetView';
import {
  HeadingAnchorContext,
  TocSourceContext,
} from '@/features/materials/staticNodeComponents';
import { DEFAULT_NOTE_FONT } from '@/features/notes/noteFont';
import { QuizPageHeader } from '@/features/quizzes/QuizPageHeader';
import { cn } from '@/lib/cn';
import { PublicEmbed } from './PublicEmbed';
import { PublicEmbedsContext } from './publicEmbeds';
import { Reader } from './Reader';

/** A node's text, as search snippets and the repeated-title check read it. */
export const plainText = (node: unknown): string =>
  typeof node === 'object' && node
    ? 'text' in node && typeof node.text === 'string'
      ? node.text
      : 'children' in node && Array.isArray(node.children)
        ? node.children.map(plainText).join('')
        : ''
    : '';

/** The page title already names the note, so a first heading that repeats it
 * is left out. */
export function withoutRepeatedTitle(
  content: unknown,
  title: string
): MaterialDocument | null {
  const document = parseMaterialDocument(content);
  if (!document) return null;
  const [first, ...rest] = document.value;
  return first?.type === 'h1' && plainText(first).trim() === title.trim()
    ? { ...document, value: rest }
    : document;
}

const HEADING = /^h[1-6]$/;
// Assign the same fragment ids before splitting a long note into streamed slices.
export function noteOutline(value: MaterialValue) {
  const headings = value.filter(
    (node) => HEADING.test(node.type) && plainText(node).trim()
  );
  const level = headings.reduce(
    (min, node) => Math.min(min, Number(node.type[1])),
    6
  );
  const anchors = new Map<unknown, string>();
  const sections = headings.map((node, index) => {
    const id = 'section-' + (index + 1);
    anchors.set(node.id, id);
    return {
      depth: Number(node.type[1]) - level,
      id,
      title: plainText(node).trim(),
    };
  });
  return { anchors, sections };
}

type NoteProps = {
  outline: ReturnType<typeof noteOutline>;
  mathMarkup: (tex: string, displayMode: boolean) => string;
  note: AnonymousNote;
  /** The whole note's blocks, for its table of contents. */
  toc: MaterialValue;
  token: string;
};

/** What a shared note's blocks render in, for the whole page and for each
 * streamed slice alike. */
function NoteContexts({
  children,
  mathMarkup,
  outline,
  note,
  toc,
  token,
}: NoteProps & { children: ReactNode }) {
  // Film blocks and the embedded sets' card films alike.
  const readFilm = useMemo(
    () => (fileId: string, signal: AbortSignal) =>
      anonymousNoteFilm(token, fileId, signal),
    [token]
  );
  return (
    <PublicPageContext.Provider value>
      <AssetUrlContext.Provider
        value={(assetId) => anonymousNoteAssetUrl(token, assetId)}
      >
        <PublicEmbedsContext.Provider
          value={{
            embeds: new Map(note.embeds.map((embed) => [embed.id, embed])),
            token,
          }}
        >
          <PublicFilmContext.Provider value={readFilm}>
            <EmbedViewContext.Provider value={PublicEmbed}>
              <StaticMathContext.Provider value={mathMarkup}>
                <TocSourceContext.Provider value={toc}>
                  <HeadingAnchorContext.Provider value={outline.anchors}>
                    {children}
                  </HeadingAnchorContext.Provider>
                </TocSourceContext.Provider>
              </StaticMathContext.Provider>
            </EmbedViewContext.Provider>
          </PublicFilmContext.Provider>
        </PublicEmbedsContext.Provider>
      </AssetUrlContext.Provider>
    </PublicPageContext.Provider>
  );
}

/** The note's blocks, as `SharedNote` draws them. */
export function NoteBlocks({
  document,
  ...props
}: NoteProps & { document: MaterialDocument }) {
  return (
    <NoteContexts {...props}>
      {/* Blocks out of view skip style, layout and paint until scrolled
          near, so a long note's first paint and main thread do not pay for
          all of it. The clip margin keeps list markers, which draw outside
          their block; an equation is left out, as containment would stop
          its margins collapsing. Every box stays where it was. */}
      <MaterialPreview
        className="mx-0 min-h-0 px-0 pt-0 pb-8 sm:px-0 md:max-w-none [&>:not(.slate-equation)]:[contain-intrinsic-size:auto_2.5rem] [&>:not(.slate-equation)]:[content-visibility:auto] [&>:not(.slate-equation)]:[overflow-clip-margin:4rem]"
        content={document}
        isStandalone
        kind="note"
        title={props.note.name}
      />
    </NoteContexts>
  );
}

/** `/share/notes/{token}`, rendered only by the Worker: everyone gets the same
 * edge-cached HTML, and the browser hydrates just its islands (Island.tsx). */
export function SharedNote({
  document,
  ...props
}: NoteProps & { document: MaterialDocument }) {
  const { note } = props;
  const font = note.noteFont ?? DEFAULT_NOTE_FONT;
  return (
    <Reader
      header={
        <QuizPageHeader
          byline={
            <PublicByline
              author={note.author}
              description={note.description}
              tags={note.tags}
              updatedAt={note.updatedAt}
            />
          }
          className="px-4 pt-4 sm:px-6 sm:pt-2"
          title={
            <span
              className={cn(
                font === 'fustat' && 'font-note-fustat',
                font === 'gsf' && 'font-note-gsf',
                font === 'system' && 'font-note-system'
              )}
            >
              {note.name}
            </span>
          }
          trail={[]}
        />
      }
      sections={props.outline.sections}
    >
      <div className="px-4 pt-4 pb-8 sm:px-6 sm:pt-6" data-note-font={font}>
        <NoteBlocks document={document} {...props} />
        <MaterialAttributionFooter provenance={note.provenance} />
      </div>
    </Reader>
  );
}
