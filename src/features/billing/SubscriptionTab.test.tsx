import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import type { PlanTier } from '@/api/types';
import { m } from '@/i18n';
import { SubscriptionTab } from './SubscriptionTab';

const plan = vi.hoisted(() => ({ tier: 'free' as PlanTier }));
const idle = vi.hoisted(() => () => ({
  isPending: false,
  mutate: vi.fn(),
  mutateAsync: vi.fn(),
}));
vi.mock('@/api/hooks', () => ({
  useBilling: () => ({ data: { planTier: plan.tier } }),
  useBillingCheckout: idle,
  useBillingPortal: idle,
  useBillingPortalCancel: idle,
  useCancelReloadRetry: idle,
  useInvoices: () => ({ data: { items: [] } }),
  useUsage: () => ({ data: undefined }),
}));

// Epo 2026-12-28: only SQL grants Internal, so its tab offers no plan change.
it.each([
  {
    action: m.billing_upgrade_pro(),
    label: m.subscription_plan_free(),
    tier: 'free',
  },
  {
    action: m.subscription_manage(),
    label: m.subscription_plan_pro(),
    tier: 'pro',
  },
  {
    action: undefined,
    label: m.subscription_plan_internal(),
    tier: 'internal',
  },
] as const)('shows the $tier plan with its own way forward', (shown) => {
  plan.tier = shown.tier;
  const html = renderToStaticMarkup(<SubscriptionTab />);
  expect(html).toContain(`>${shown.label}</p>`);
  const actions = [m.billing_upgrade_pro(), m.subscription_manage()];
  expect(actions.filter((action) => html.includes(action))).toEqual(
    shown.action ? [shown.action] : []
  );
});
