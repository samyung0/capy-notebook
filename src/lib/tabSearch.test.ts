import { describe, expect, it } from 'vitest';
import { parseBillingSearch, parseSettingsSearch } from './tabSearch';

describe('tab search', () => {
  it('keeps known tabs and drops anything else', () => {
    expect(parseSettingsSearch({ tab: 'llm' })).toEqual({ tab: 'editor' });
    expect(parseSettingsSearch({ q: 'AI', tab: 'editor' })).toEqual({
      q: 'AI',
      tab: 'editor',
    });
    expect(parseSettingsSearch({ tab: 'subscription' })).toEqual({});
    expect(parseBillingSearch({ tab: 'subscription' })).toEqual({
      tab: 'subscription',
    });
    expect(parseBillingSearch({})).toEqual({});
  });
});
