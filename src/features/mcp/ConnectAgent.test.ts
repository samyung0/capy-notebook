import { expect, it } from 'vitest';
import { vscodeInstallLink } from './ConnectAgent';

it("hands VS Code's install page the address as an http server named capy", () => {
  const link = new URL(vscodeInstallLink('https://mcp.capynotebook.com/mcp'));
  expect(link.origin + link.pathname).toBe(
    'https://insiders.vscode.dev/redirect/mcp/install'
  );
  expect(link.searchParams.get('name')).toBe('capy');
  expect(JSON.parse(link.searchParams.get('config') ?? '')).toEqual({
    type: 'http',
    url: 'https://mcp.capynotebook.com/mcp',
  });
});
