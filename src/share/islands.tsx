import { type ComponentType, lazy, StrictMode } from 'react';
import { createRoot, hydrateRoot } from 'react-dom/client';
import { anonymousNoteAssetUrl, anonymousNoteFilm } from '@/api/anonymous';
import { USE_MSW } from '@/api/auth';
import { AppToaster } from '@/components/app/AppToaster';
import { TooltipProvider } from '@/components/ui/Tooltip';
import { ChemistryDialogHost } from '@/features/chemistry/host';
import { PublicFilmContext } from '@/features/films/publicFilm';
import {
  type EmbedProps,
  EmbedUnavailable,
  EmbedViewContext,
} from '@/features/materials/embeds/EmbedView';
import {
  type IslandName,
  PublicPageContext,
} from '@/features/materials/Island';
import { AssetUrlContext } from '@/features/materials/MediaAssetView';
import {
  EmbedSlot,
  FigureView,
  HtmlEmbedView,
  MermaidView,
  StaticMediaAsset,
} from '@/features/materials/staticViews';
import { PublicFilm } from './PublicFilm';
import { PublicEmbedsContext, usePublicEmbed } from './publicEmbeds';
import type { ShareState } from './state';

/* A server-rendered note's islands (features/materials/Island.tsx), hydrated
   from the props the server wrote beside them. Only this file and what the
   present islands need load; a note without islands loads none of it. */

// Each kind's code loads only when the note embeds that kind; the island's
// Suspense (staticViews.tsx EmbedSlot) keeps the server's HTML meanwhile.
const PublicQuizEmbed = lazy(() =>
  import('./PublicQuizEmbed').then((mod) => ({ default: mod.PublicQuizEmbed }))
);
const PublicFlashcardsEmbed = lazy(() =>
  import('./PublicFlashcardsEmbed').then((mod) => ({
    default: mod.PublicFlashcardsEmbed,
  }))
);

/** PublicEmbed.tsx as the browser hydrates it. */
function PublicEmbed({ materialId }: EmbedProps) {
  const found = usePublicEmbed(materialId);
  if (!found) return <EmbedUnavailable />;
  return found.embed.kind === 'quiz' ? (
    <PublicQuizEmbed {...found} />
  ) : (
    <PublicFlashcardsEmbed {...found} />
  );
}

const VIEWS = {
  embed: EmbedSlot,
  figure: FigureView,
  film: PublicFilm,
  html: HtmlEmbedView,
  media: StaticMediaAsset,
  mermaid: MermaidView,
} satisfies Record<IslandName, unknown>;

export async function hydrateIslands(
  state: Extract<ShareState, { kind: 'notes' }>,
  islands: HTMLElement[]
) {
  if (USE_MSW) {
    const { startMockServer } = await import('@/mocks/browser');
    await startMockServer();
  }
  const embeds = {
    embeds: new Map(state.embeds.map((embed) => [embed.id, embed])),
    token: state.token,
  };
  const readFilm = (fileId: string, signal: AbortSignal) =>
    anonymousNoteFilm(state.token, fileId, signal);
  for (const [index, island] of islands.entries()) {
    // Each island's props are the ones the server wrote for that view.
    const View = VIEWS[
      island.dataset.island as IslandName
    ] as ComponentType<object>;
    hydrateRoot(
      island,
      <StrictMode>
        <TooltipProvider>
          <PublicPageContext.Provider value>
            <AssetUrlContext.Provider
              value={(assetId) => anonymousNoteAssetUrl(state.token, assetId)}
            >
              <PublicEmbedsContext.Provider value={embeds}>
                <PublicFilmContext.Provider value={readFilm}>
                  <EmbedViewContext.Provider value={PublicEmbed}>
                    <View {...JSON.parse(island.dataset.islandProps ?? '{}')} />
                  </EmbedViewContext.Provider>
                </PublicFilmContext.Provider>
              </PublicEmbedsContext.Provider>
            </AssetUrlContext.Provider>
          </PublicPageContext.Provider>
        </TooltipProvider>
      </StrictMode>,
      // Each embed is a separate root. Its live controls (notably matching
      // radio groups) need unique ids even for two copies of one quiz.
      { identifierPrefix: `island-${index}-` }
    );
  }
  // Dialogs and grading toasts are shared across all islands on the page.
  const extras = document.body.appendChild(document.createElement('div'));
  createRoot(extras).render(
    <>
      <AppToaster />
      <ChemistryDialogHost />
    </>
  );
}
