import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, expect, it, vi } from 'vitest';
import { AccountState, StorageUsageLevel } from '@/api/types';
import { m } from '@/i18n';
import { AccountStatusBanner } from './AccountStatusBanner';

const state = vi.hoisted(() => ({
  account: undefined as Record<string, unknown> | undefined,
  online: true,
}));
vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to }: { children: ReactNode; to: string }) => (
    <a href={to}>{children}</a>
  ),
}));
vi.mock('@/api/hooks', () => ({
  useMe: () => ({ data: { account: state.account } }),
}));
vi.mock('@/lib/online', () => ({ useOnlineStatus: () => state.online }));

const render = (node: ReactNode) =>
  renderToStaticMarkup(node).replaceAll('&#x27;', "'");
const storage = (storageUsage: string) => ({
  state: AccountState.active,
  storageLimitBytes: 100_000_000,
  storageUsage,
  storageUsedBytes: 96_000_000,
});

beforeEach(() => {
  state.account = undefined;
  state.online = true;
});

it('shows one state, frozen before the rest', () => {
  for (const [account, title] of [
    [
      {
        ...storage(StorageUsageLevel.full),
        state: AccountState.over_quota_frozen,
      },
      m.account_banner_frozen_title(),
    ],
    [
      {
        ...storage(StorageUsageLevel.full),
        state: AccountState.over_quota_grace,
      },
      m.account_banner_grace_title(),
    ],
    [storage(StorageUsageLevel.full), m.account_banner_full_title()],
    [storage(StorageUsageLevel.near_limit), m.account_banner_near_title()],
  ] as const) {
    state.account = account;
    state.online = false;
    const html = render(<AccountStatusBanner />);
    expect(html).toContain(title);
    expect(html).toContain('href="/billing"');
  }
});

it('the connection comes after the account, with no links', () => {
  state.online = false;
  const offline = render(<AccountStatusBanner />);
  expect(offline).toContain(m.connection_offline_title());
  expect(offline).not.toContain('<a ');
});

it('says how much storage is used and links to the subscription', () => {
  state.account = storage(StorageUsageLevel.near_limit);
  const small = render(<AccountStatusBanner />);
  expect(small).toContain('data-kind="near"');
  expect(small).toContain(m.account_banner_subscription());
  expect(small).toContain(
    m.account_banner_near_body({ limit: '100 MB', used: '96 MB' })
  );
});

it('shows nothing with nothing wrong', () => {
  state.account = storage(StorageUsageLevel.ok);
  const healthy = render(<AccountStatusBanner />);
  expect(healthy).toBe('');
});
