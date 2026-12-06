import type { MCPConnection } from '@/api/types';
import { Avatar } from '@/components/ui/Avatar';
import { cn } from '@/lib/cn';
import { type App, appLabel } from './labels';

/** Official apps' marks (public/apps, credited on the Credits page), only for
 * an app the server recognised from what a client cannot fake: its CIMD URL or
 * its redirect addresses, never its own name. One-colour marks take the
 * brand's colour, black ones the text colour; VS Code's icon keeps its own. */
const LOGOS: Record<App, { src: string; color?: string; ownColors?: true }> = {
  chatgpt: { src: '/apps/openai.svg' },
  claude: { color: '#D97757', src: '/apps/claude.svg' },
  claude_code: { color: '#D97757', src: '/apps/claude.svg' },
  codex: { src: '/apps/openai.svg' },
  cursor: { src: '/apps/cursor.svg' },
  vscode: { ownColors: true, src: '/apps/vscode.svg' },
  zed: { color: '#084CCF', src: '/apps/zed.svg' },
};

/** A connected app's tile: its official mark when recognised, else its
 * name's first letter. The app's own logo_uri is never loaded: it would be a
 * third-party (or attacker-chosen) image fetched on every view. */
export function AppLogo({
  app,
  className,
}: {
  app: Pick<MCPConnection, 'clientApp' | 'clientId' | 'clientName'>;
  className: string;
}) {
  if (!app.clientApp)
    return (
      <Avatar
        aria-hidden
        className={className}
        name={appLabel(app).slice(0, 1)}
      />
    );
  return <AppMark app={app.clientApp} className={className} />;
}

/** An official app's mark on its tile (Connected apps' rows, Connect an
 * agent's steps). */
export function AppMark({ app, className }: { app: App; className: string }) {
  const logo = LOGOS[app];
  return (
    <span
      aria-hidden
      className={cn('flex shrink-0 items-center justify-center', className)}
    >
      {logo.ownColors ? (
        <img alt="" className="size-[62%]" src={logo.src} />
      ) : (
        <span
          className="size-[62%] bg-current"
          style={{
            color: logo.color,
            mask: `url(${logo.src}) center / contain no-repeat`,
            // Chromium before 120 knows only the prefixed shorthand.
            WebkitMask: `url(${logo.src}) center / contain no-repeat`,
          }}
        />
      )}
    </span>
  );
}
