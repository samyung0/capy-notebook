import { type ReactNode, useState } from 'react';
import { SettingRow } from '@/components/app/tabPanel';
import { Accordion } from '@/components/ui/Accordion';
import { Button } from '@/components/ui/Button';
import { Input, InputTitle } from '@/components/ui/Input';
import { userToast } from '@/components/ui/userToast';
import { m } from '@/i18n';
import { AppMark } from './AppLogo';
import { APP_NAMES, type App } from './labels';

/** VS Code's install page, as GitHub's own MCP server links it: it hands the
 * server to VS Code, which asks before adding it. */
export const vscodeInstallLink = (url: string) =>
  `https://insiders.vscode.dev/redirect/mcp/install?${new URLSearchParams({
    config: JSON.stringify({ type: 'http', url }),
    name: 'capy',
  })}`;

/** Settings → Connected apps' Connect an agent (Epo 2026-12-03, mock C): the
 * address to copy, and a folded step per app in hint text, VS Code's as a
 * link to its install page. Cursor has no step: its docs now redirect to
 * another product's, so its install link could not be checked. */
export function ConnectAgent({ url }: { url: string }) {
  const [copied, setCopied] = useState(false);
  const [open, setOpen] = useState(false);

  async function copy() {
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      userToast({
        description: url,
        title: m.share_copy_failed(),
        variant: 'warning',
      });
    }
  }

  const steps: { app: App; hint: ReactNode }[] = [
    { app: 'claude', hint: m.mcp_step_claude() },
    { app: 'chatgpt', hint: m.mcp_step_chatgpt() },
    { app: 'claude_code', hint: m.mcp_step_claude_code({ url }) },
    {
      app: 'vscode',
      hint: (
        <a
          className="underline underline-offset-2 hover:text-fg"
          href={vscodeInstallLink(url)}
          rel="noreferrer"
          target="_blank"
        >
          {m.mcp_step_vscode()}
        </a>
      ),
    },
  ];

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-1">
        <InputTitle>{m.mcp_connect_title()}</InputTitle>
        <p className="t-meta text-fg-muted">{m.mcp_connect_hint()}</p>
      </div>
      <div className="flex items-center gap-2">
        <Input
          aria-label={m.mcp_connect_title()}
          readOnly
          type="text"
          value={url}
          wrapperClassName="min-w-0 flex-1"
        />
        <Button
          iconLeft={copied ? 'check' : 'copy'}
          onClick={copy}
          variant="outline"
        >
          {copied ? m.action_copied() : m.action_copy()}
        </Button>
      </div>
      <Accordion
        label={m.mcp_connect_how()}
        onToggle={() => setOpen((o) => !o)}
        open={open}
      >
        <div className="flex flex-col gap-4 py-2">
          {steps.map((step) => (
            <SettingRow
              hint={
                <span className="[overflow-wrap:anywhere]">{step.hint}</span>
              }
              icon={
                <AppMark
                  app={step.app}
                  className="size-7 rounded-button bg-surface-dark sm:size-8"
                />
              }
              key={step.app}
              title={APP_NAMES[step.app]}
            >
              {null}
            </SettingRow>
          ))}
        </div>
      </Accordion>
    </div>
  );
}
