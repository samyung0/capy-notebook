import { escapeHTML, jsonForHTML } from '@/lib/html';
import { indexableShare } from '@/lib/shareLink';

/* The head every public page carries (workspace summaries and /share/*):
   title, description, canonical, robots, Open Graph, a Twitter card and
   schema.org JSON-LD. */

const TRAILING_HIGH_SURROGATE = /[\uD800-\uDBFF]$/;

/** Text cut at a word boundary to fit a search snippet. */
export function snippet(text: string, max = 160): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  if (flat.length <= max) return flat;
  const cut = flat.slice(0, max - 1).replace(TRAILING_HIGH_SURROGATE, '');
  const space = cut.lastIndexOf(' ');
  return `${space > max / 2 ? cut.slice(0, space) : cut}…`;
}

// The share renderer serves English. Avoid titles like “Cell quiz – Practice Quiz”.
const KIND_LABELS = {
  flashcards: 'Flashcards',
  note: 'Study Notes',
  quiz: 'Practice Quiz',
  workspace: 'Study Workspace',
};
const TITLE_WORDS = {
  flashcards: /\bflash\s?cards?\b/i,
  note: /\bnotes?\b/i,
  quiz: /\bquiz(?:zes)?\b/i,
  workspace: /\bworkspace\b/i,
};

export function seoHead({
  author,
  canonical,
  description,
  imagePath,
  privacy,
  jsonLd,
  modified,
  name,
  tags,
  kind,
}: {
  author?: string;
  canonical: string;
  description: string;
  imagePath?: string;
  privacy: string;
  /** The item's own schema.org fields; the shared ones are added here. */
  jsonLd: Record<string, unknown>;
  /** ISO time of the last change, when the item has one. */
  modified?: string;
  name: string;
  tags?: string[];
  kind: 'note' | 'quiz' | 'flashcards' | 'workspace';
}): string {
  const title = TITLE_WORDS[kind].test(name)
    ? name
    : `${name} – ${KIND_LABELS[kind]}`;
  const { origin } = new URL(canonical);
  const indexable = indexableShare(origin, privacy);
  const image = imagePath && origin + imagePath;
  const meta = (key: 'name' | 'property', id: string, content: string) =>
    `<meta ${key}="${id}" content="${escapeHTML(content)}">`;
  return [
    `<title>${escapeHTML(title)} | Capy Notebook</title>`,
    meta('name', 'description', description),
    `<link rel="canonical" href="${escapeHTML(canonical)}">`,
    meta('name', 'robots', indexable ? 'index, follow' : 'noindex, nofollow'),
    meta('property', 'og:type', modified ? 'article' : 'website'),
    meta('property', 'og:title', title),
    meta('property', 'og:description', description),
    meta('property', 'og:url', canonical),
    image ? meta('property', 'og:image', image) : '',
    meta('property', 'og:site_name', 'Capy Notebook'),
    // Public pages are English only.
    meta('property', 'og:locale', 'en_US'),
    modified ? meta('property', 'article:modified_time', modified) : '',
    meta('name', 'twitter:card', image ? 'summary_large_image' : 'summary'),
    image ? meta('name', 'twitter:image', image) : '',
    meta('name', 'twitter:title', title),
    meta('name', 'twitter:description', description),
    `<script type="application/ld+json">${jsonForHTML({
      '@context': 'https://schema.org',
      ...jsonLd,
      description,
      image,
      keywords: tags?.length ? tags : undefined,
      name,
      url: canonical,
      ...(author ? { author: { '@type': 'Person', name: author } } : {}),
      ...(modified ? { dateModified: modified } : {}),
      isAccessibleForFree: true,
    })}</script>`,
  ].join('');
}
