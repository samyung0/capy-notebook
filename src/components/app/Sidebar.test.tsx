import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { m } from '@/i18n';

const route = vi.hoisted(() => ({ pathname: '/' }));
vi.mock('@tanstack/react-router', () => ({
  Link: ({
    'aria-label': label,
    children,
    className,
    to,
  }: {
    'aria-label'?: string;
    children: ReactNode;
    className?: string;
    to: string;
  }) => (
    <a aria-label={label} className={className} href={to}>
      {children}
    </a>
  ),
  useRouterState: ({
    select,
  }: {
    select: (state: { location: { pathname: string } }) => unknown;
  }) => select({ location: { pathname: route.pathname } }),
}));
const todo = vi.hoisted(() => ({ workspaces: [] as object[] }));
vi.mock('@/api/hooks', () => ({
  useTodo: () => ({ data: todo }),
  useUnreadNotificationCount: () => ({ data: { count: 0 } }),
}));
const flags = vi.hoisted(() => ({ explore: true }));
vi.mock('@/lib/features', async (load) => {
  const actual = await load<typeof import('@/lib/features')>();
  return {
    ...actual,
    features: {
      ...actual.features,
      get explore() {
        return flags.explore;
      },
    },
  };
});
const publicBank = vi.hoisted(() => ({ id: '' }));
vi.mock('@/api/itemBanks', () => ({
  useBankPublicOnly: (bankId?: string) => !!bankId && bankId === publicBank.id,
}));
vi.mock('@/features/guide/GettingStartedRow', () => ({
  GettingStartedRow: () => null,
}));
vi.mock('./SearchDialog', () => ({ SearchDialog: () => null }));
vi.mock('./ProfileMenu', () => ({
  ProfileMenu: () => null,
  ProfileRow: () => null,
}));

const { Sidebar } = await import('./Sidebar');

/** The nav row linking to `href`. */
const row = (html: string, href: string) =>
  html.split('<a ').find((link) => link.includes(`href="${href}"`));

it('opens the account chat at /chat from its Chat row, active there', () => {
  const chat = row(renderToStaticMarkup(<Sidebar account />), '/chat');
  expect(chat).toContain(m.nav_agent());
  expect(chat).not.toContain('bg-action');

  route.pathname = '/chat/conv_1';
  expect(row(renderToStaticMarkup(<Sidebar account />), '/chat')).toContain(
    'bg-action'
  );
});

it('puts a dot on the To do row while anything is open', () => {
  expect(row(renderToStaticMarkup(<Sidebar />), '/todo')).not.toContain(
    'bg-solid-error'
  );
  todo.workspaces = [
    {
      items: [{ draft: false, id: 'a', mine: { done: false } }],
      manages: false,
      workspaceId: 'w',
    },
  ];
  const todoRow = row(renderToStaticMarkup(<Sidebar />), '/todo');
  expect(todoRow).toContain('bg-solid-error');
  expect(todoRow).toContain(m.todo_nav_count({ count: '1' }));
});

it('marks Explore, not Question banks, on a bank reached because it is public', () => {
  route.pathname = '/question-banks/bk_mine';
  expect(row(renderToStaticMarkup(<Sidebar />), '/question-banks')).toContain(
    'bg-action'
  );
  publicBank.id = 'bk_pub';
  route.pathname = '/question-banks/bk_pub';
  const html = renderToStaticMarkup(<Sidebar account />);
  expect(row(html, '/question-banks')).not.toContain('bg-action');
  expect(row(html, '/explore')).toContain('bg-action');
});

it('features Explore between the tools and account footer on desktop and in the drawer', () => {
  route.pathname = '/';
  for (const onNavigate of [undefined, vi.fn()]) {
    const html = renderToStaticMarkup(
      <Sidebar account onNavigate={onNavigate} />
    );
    expect(row(html, '/explore')).toContain('rainbow-edge');
    expect(html.indexOf('href="/explore"')).toBeGreaterThan(
      html.indexOf('href="/question-banks"')
    );
    expect(html.indexOf('href="/explore"')).toBeLessThan(
      html.indexOf(m.profile_menu_settings())
    );
  }
});

it('marks Question banks on a public bank while Explore is off, and on a path that does not decode', () => {
  publicBank.id = 'bk_pub';
  flags.explore = false;
  route.pathname = '/question-banks/bk_pub';
  expect(row(renderToStaticMarkup(<Sidebar />), '/question-banks')).toContain(
    'bg-action'
  );
  flags.explore = true;
  route.pathname = '/question-banks/%E0%A4';
  expect(row(renderToStaticMarkup(<Sidebar />), '/question-banks')).toContain(
    'bg-action'
  );
});
