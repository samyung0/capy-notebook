import { createElement } from 'react';
import { renderToStaticMarkup, renderToString } from 'react-dom/server';
import { z } from 'zod';
import type { WorkspaceSummary } from '@/api/types';
import { PublicNav } from '@/components/app/PublicHeader';
import { m } from '@/i18n';
import { escapeHTML } from '@/lib/html';
import { seoHead, snippet } from '@/lib/seoHead';
import type { ShareKind } from '@/share/state';
import { failureCopy, SummaryFailure } from './SummaryFailure';
import { WorkspacePreview } from './WorkspacePreview';

/* The site Worker's renderer for `/w/{id}` workspace summaries and the error
   pages (workers/site/handler.ts). It ships inside the share renderer's build
   (src/share/server.tsx sets the locale), so both share one React and one
   copy of the app code the Worker loads only when a page renders. */

// Keep the Worker's cold start independent of the app's generated validators.
const file = z.object({
  addedAt: z.iso.datetime({ offset: true }),
  materialKind: z.enum(['note', 'diagram', 'mindmap']).optional(),
  name: z.string(),
  sizeBytes: z.number(),
  thumbnail: z
    .string()
    .regex(/^[a-f0-9]{32}$/)
    .optional(),
});
export const summarySchema = z.object({
  author: z.string(),
  authorAvatarUrl: z.string().optional(),
  cover: z
    .object({
      color: z.string().regex(/^#[0-9a-f]{6}$/),
      imageUrl: z.string().optional(),
      kind: z.enum(['math', 'latin', 'kana']).optional(),
      line: z.string().optional(),
      pattern: z.string().optional(),
      seed: z.string().optional(),
      style: z.enum([
        'symbols',
        'doodles',
        'shelf',
        'paper',
        'type',
        'geo',
        'hero',
        'abstract',
        'flat',
        'image',
      ]),
      x: z.number().optional(),
      y: z.number().optional(),
    })
    .optional(),
  description: z.string(),
  files: z.array(file),
  iconId: z.string().regex(/^[a-z]+-[0-9]+$/),
  iconImageUrl: z.string().optional(),
  materials: z.array(
    z.object({
      kind: z.enum(['quiz', 'flashcards']),
      title: z.string(),
    })
  ),
  name: z.string(),
  privacy: z.enum(['public', 'link']),
  tags: z.array(z.string()),
  topics: z.array(z.object({ files: z.array(file), name: z.string() })),
});

/** The theme switch and Sign in work without React (publicChrome.ts). */
const publicNav = () => renderToString(createElement(PublicNav));

export function renderSummary(
  template: string,
  summary: WorkspaceSummary,
  id: string,
  sharePath: string,
  appOrigin: string
): string {
  const canonical = `${appOrigin}${sharePath}`;
  // The share token rides along once: the app presents it, then opens the
  // workspace by id (Sam 2026-10-18).
  const token = sharePath.slice('/w/'.length);
  const openURL = `/open/${token}`;
  const fileCount =
    summary.files.length +
    summary.topics.reduce((count, topic) => count + topic.files.length, 0);
  const counts = m.workspace_card_meta({
    files: String(fileCount),
    topics: String(summary.topics.length),
  });
  const header = seoHead({
    author: summary.author || undefined,
    canonical,
    description:
      snippet(summary.description) ||
      snippet(
        m.share_seo_workspace({ meta: counts, name: summary.name }) +
          ' ' +
          summary.topics
            .slice(0, 3)
            .map((topic) => topic.name)
            .join(', ')
      ),
    imagePath:
      summary.cover?.style === 'image' && summary.cover.imageUrl
        ? `/p/workspaces/${token}/images/cover`
        : undefined,
    jsonLd: { '@type': 'CreativeWork' },
    kind: 'workspace',
    name: summary.name,
    privacy: summary.privacy,
    tags: summary.tags,
  });
  const body = renderToStaticMarkup(
    createElement(WorkspacePreview, { fileCount, id, openURL, summary, token })
  );
  return template
    .replace('<!--capy-summary-head-->', () => header)
    .replace('<!--capy-summary-body-->', () => body);
}

export function renderFailure(
  status: number,
  template?: string,
  kind?: ShareKind
): string {
  const unavailable = status === 404;
  const { body, retry, title } = failureCopy(status, kind);
  if (template?.includes('<!--capy-summary-body-->')) {
    return template
      .replace(
        '<!--capy-summary-head-->',
        `<title>${escapeHTML(title)} | Capy Notebook</title><meta name="robots" content="noindex,nofollow">`
      )
      .replace(
        '<!--capy-summary-body-->',
        `<div class="summary-shell">${unavailable ? '' : `<header class="summary-header"><a class="summary-brand" href="/">Capy Notebook</a>${publicNav()}</header>`}<main class="summary-panel">${renderToString(createElement(SummaryFailure, { kind, status }))}</main></div>`
      );
  }
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>${escapeHTML(title)} | Capy Notebook</title><body style="font:16px/1.6 system-ui;margin:12vh auto;padding:24px;max-width:580px">${unavailable ? '' : '<a href="/">Capy Notebook</a>'}<h1>${escapeHTML(title)}</h1><p>${escapeHTML(body)}</p>${retry ? `<a href="">${escapeHTML(m.error_action_retry())}</a>` : ''}</body></html>`;
}
