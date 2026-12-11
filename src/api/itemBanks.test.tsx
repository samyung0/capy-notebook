import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { itemBankKeys, useBankPublicOnly } from './itemBanks';
import type { ItemBank } from './types';

vi.mock('@/api/auth', () => ({
  authHeaders: async () => ({}),
  USE_MSW: false,
}));

const bank = (id: string, publicOnly: boolean): ItemBank => ({
  count: 3,
  description: '',
  id,
  isDefault: false,
  name: id,
  owner: { id: 'u_lee', name: 'Ms Lee' },
  privacy: 'public',
  publicOnly,
  role: 'viewer',
  shares: [],
  updatedAt: '2026-12-01T10:00:00Z',
});

function PublicOnly({ bankId }: { bankId?: string }) {
  return <>{String(useBankPublicOnly(bankId))}</>;
}

// The sidebar marks Explore from the bank its page already read.
it('reads whether the open bank is public-only from the cached bank', () => {
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  const qc = new QueryClient();
  qc.setQueryData(itemBankKeys.bank('bk_pub'), bank('bk_pub', true));
  qc.setQueryData(itemBankKeys.bank('bk_shared'), bank('bk_shared', false));
  const read = (bankId?: string) =>
    renderToStaticMarkup(
      <QueryClientProvider client={qc}>
        <PublicOnly bankId={bankId} />
      </QueryClientProvider>
    );

  expect(read('bk_pub')).toBe('true');
  expect(read('bk_shared')).toBe('false');
  // A bank not read yet is not fetched for the nav.
  expect(read('bk_unread')).toBe('false');
  expect(fetch).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
});
