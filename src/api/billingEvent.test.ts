import { QueryClient, QueryObserver } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';
import { qk } from './client';
import { applyNotificationEvent } from './hooks';

describe('billing stream event', () => {
  it('refetches billing, leaving a pending billing save to its own refetch', () => {
    const qc = new QueryClient();
    const invalidate = vi.spyOn(qc, 'invalidateQueries');
    applyNotificationEvent(qc, { type: 'billing' });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: qk.billing });

    invalidate.mockClear();
    vi.spyOn(qc, 'isMutating').mockReturnValue(1);
    applyNotificationEvent(qc, { type: 'billing' });
    expect(invalidate).not.toHaveBeenCalled();
  });

  it('reads billing again when its event comes while the first read is out', async () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    let card: string | null = null;
    let land = () => {};
    const queryFn = vi.fn(async () => {
      if (queryFn.mock.calls.length > 1) return { card };
      const seen = card;
      await new Promise<void>((resolve) => {
        land = resolve;
      });
      return { card: seen };
    });
    const billing = new QueryObserver(qc, { queryFn, queryKey: qk.billing });
    const stop = billing.subscribe(() => {});
    card = 'visa-4242';
    applyNotificationEvent(qc, { type: 'billing' });
    land();
    await vi.waitFor(() =>
      expect(billing.getCurrentResult().data).toEqual({ card: 'visa-4242' })
    );
    expect(queryFn).toHaveBeenCalledTimes(2);
    stop();
  });
});
