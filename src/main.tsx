import { zodConfig } from './lib/zodJitless';
// Before Sentry or the router read the address (urlTokenStash.ts).
import './lib/bootUrlTokens';
// After the tokens leave the address, before the router reads it.
import './lib/bootSignIn';
// The first stylesheet, so Tailwind sets the cascade layer order: a
// component's `@layer components` loaded earlier ranks it below base.
import './styles/tailwind.css';
import { QueryClientProvider } from '@tanstack/react-query';
import {
  Link,
  RouterContextProvider,
  RouterProvider,
} from '@tanstack/react-router';
import { lazy, StrictMode, Suspense } from 'react';
import { createRoot } from 'react-dom/client';
import { USE_MSW } from './api/auth';
import { signedInBoot } from './api/bootCache';
import { queryClient } from './api/queryClient';
import { AppErrorBoundary } from './components/app/AppErrorBoundary';
import { AppToaster } from './components/app/AppToaster';
import { AppAuthProvider } from './components/app/AuthProvider';
import { FirstLoadLoader } from './components/app/BootLoader';
import { provideRecoveryWriter } from './features/collaboration/recoveryDownload';
import { getLocale } from './i18n';
import {
  initErrorReporting,
  reportReactError,
  startReplay,
} from './lib/observability';
import { startPressFeedback } from './lib/pressFeedback';
import { whenIdle } from './lib/whenIdle';
import { router } from './router';
import { ThemeProvider } from './theme/ThemeProvider';
import 'streamdown/styles.css';
import { TooltipProvider } from './components/ui/Tooltip';
import { listenForExtractionEnds } from './features/makeQuiz/extractionEnd';
import { nextQuizDialog } from './features/makeQuiz/quizRuns';
import { CrumbLinkContext } from './features/quizzes/QuizPageHeader';
import { SourceTransferPanel } from './features/workspace/SourceTransferPanel';

// Before the first render, so a crash during mount is still reported.
initErrorReporting();
// Sentry's Replay once the first page is in and the browser is idle, so its
// code never competes with the page's.
const stopReplayWait = router.subscribe('onResolved', () => {
  stopReplayWait();
  whenIdle(startReplay);
});

// A signed-in page's code starts with the entry, beside Clerk's script and
// session check, also when nothing stored lets it draw before Clerk answers
// (2026-10-18). A chunk that fails here fails again where the router loads it.
if (signedInBoot)
  for (const route of router.getMatchedRoutes(location.pathname)[0])
    router.loadRouteChunk(route)?.catch(() => undefined);

// Touch presses show as the finger lands (pressFeedback.ts).
startPressFeedback();

// The recovery strip's file writer, handed in here as the drawing board must
// never reach it (recoveryDownload.ts).
provideRecoveryWriter(async () => {
  const { saveRecoveryFile } = await import(
    './features/collaboration/deletedEditsFile'
  );
  return saveRecoveryFile;
});

// The browser picks CJK fallback fonts by the page's language: without it a
// Chinese UI could mix Japanese and Chinese faces (and their weights) in one
// row. Changing the locale reloads the page.
document.documentElement.lang = getLocale();
// Zod's own messages (form and question validation) follow the UI locale.
// Set here, not in @/i18n, so public pages that use copy load no zod. English
// is zod's default, and a locale set before zod loads still wins, so the
// Chinese messages load once the first page is in (Q908); a form checked
// before then shows zod's English message.
if (getLocale() === 'zh')
  whenIdle(() => {
    import('zod/v4/locales/zh-CN.js')
      .then(({ default: zhCN }) => Object.assign(zodConfig, zhCN()))
      .catch(() => undefined);
  });

// Mocks are on in development by default; set VITE_USE_MSW=false to hit the
// real Go gateway (Vite proxies /api → http://localhost:8080). A production
// build runs them only for the MSW benches (USE_MSW).
const MockScenarioPanel = USE_MSW
  ? lazy(() => import('./components/dev/MockScenarioPanel'))
  : null;
const UiLabPanel = import.meta.env.DEV
  ? lazy(() => import('./components/dev/UiLabPanel'))
  : null;
async function enableMocks() {
  if (!USE_MSW) return;
  const { startMockServer } = await import('./mocks/browser');
  const { registerMockCollaborationProvider } = await import(
    './mocks/collaboration'
  );
  registerMockCollaborationProvider();
  await startMockServer();
}

enableMocks().finally(() => {
  // index.html replaced the boot spinner with its reload message: a stylesheet
  // failed to load, and the app would boot unstyled over it.
  if (document.querySelector('#root > .boot-loader[role="alert"]')) return;
  listenForExtractionEnds(
    () => (router.state.location.search as { run?: string }).run,
    {
      openQuiz: (workspaceId, quizId) =>
        void router.navigate({
          params: { workspaceId },
          search: { material: quizId },
          to: '/workspaces/$workspaceId',
        }),
      pickAgain: ({ answers, paper, step, workspaceId }) =>
        void router
          .navigate({
            params: { workspaceId },
            search: {
              answers: answers.join(',') || undefined,
              make: step ?? (paper.length > 0 ? 'pages' : 'files'),
              paper: paper.join(',') || undefined,
            },
            to: '/workspaces/$workspaceId',
          })
          .then(nextQuizDialog),
      review: (workspaceId, run) =>
        void router.navigate({
          params: { workspaceId },
          search: { make: 'run', run },
          to: '/workspaces/$workspaceId',
        }),
    }
  );
  createRoot(document.getElementById('root')!, {
    onCaughtError: reportReactError,
    onUncaughtError: reportReactError,
  }).render(
    <StrictMode>
      <ThemeProvider>
        <AppAuthProvider>
          <QueryClientProvider client={queryClient}>
            <AppErrorBoundary variant="page">
              <TooltipProvider>
                <CrumbLinkContext.Provider value={Link}>
                  <RouterProvider context={{ queryClient }} router={router} />
                  {/* index.html's loader until the first page draws (Q905). */}
                  <FirstLoadLoader router={router} />
                </CrumbLinkContext.Provider>

                {MockScenarioPanel && (
                  <Suspense fallback={null}>
                    <RouterContextProvider router={router}>
                      <MockScenarioPanel />
                    </RouterContextProvider>
                  </Suspense>
                )}
                {UiLabPanel && (
                  <Suspense fallback={null}>
                    <RouterContextProvider router={router}>
                      <UiLabPanel />
                    </RouterContextProvider>
                  </Suspense>
                )}
              </TooltipProvider>
            </AppErrorBoundary>
            {/* no need for query dev tools for now */}
            {/* {import.meta.env.DEV && <ReactQueryDevtools />} */}
            {/* Outside the router so public /share routes and router error
                boundaries can surface toasts too. */}
            <AppToaster />
            {/* Uploads outlive the dialog that started them and any route. */}
            <SourceTransferPanel />
          </QueryClientProvider>
        </AppAuthProvider>
      </ThemeProvider>
    </StrictMode>
  );
});
