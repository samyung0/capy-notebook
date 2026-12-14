import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { m } from '@/i18n';
import { MaterialSettings } from './MaterialSettings';

vi.mock('@/api/hooks', () => ({
  useMaterial: () => ({
    data: undefined,
    error: new TypeError('Failed to fetch'),
    isError: true,
    isFetching: false,
    refetch: vi.fn(),
  }),
}));
vi.mock('@/components/ui/Dialog', () => ({
  SimpleDialog: ({
    children,
    title,
  }: {
    children: ReactNode;
    title: string;
  }) => (
    <div aria-label={title} role="dialog">
      {children}
    </div>
  ),
}));

it('keeps Settings open with Retry when the item fails to load', () => {
  const onClose = vi.fn();
  const html = renderToStaticMarkup(
    <MaterialSettings id="qz_1" onClose={onClose} />
  );
  expect(html).toContain(`aria-label="${m.profile_menu_settings()}"`);
  expect(html).toContain('data-error-surface="inline"');
  expect(html).toContain(m.error_action_retry());
});
