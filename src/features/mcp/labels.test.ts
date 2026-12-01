import { expect, it } from 'vitest';
import type { MCPConnection } from '@/api/types';
import { m } from '@/i18n';
import { appHost, appLabel, callTime, latestPerApp } from './labels';

const CIMD = 'https://claude.ai/oauth/mcp-oauth-client-metadata';

// Connection rows hold no client name until its metadata is read.
it('names an app by its metadata name, else its CIMD host, else its id', () => {
  expect(appLabel({ clientId: CIMD, clientName: 'Claude' })).toBe('Claude');
  expect(appHost({ clientId: CIMD, clientName: 'Claude' })).toBe('claude.ai');
  expect(appLabel({ clientId: CIMD, clientName: null })).toBe('claude.ai');
  expect(appHost({ clientId: CIMD, clientName: null })).toBeUndefined();
  expect(appLabel({ clientId: 'oac_2pW8', clientName: null })).toBe('oac_2pW8');
});

it("keeps each app's newest connection", () => {
  const row = (id: string, clientId: string) =>
    ({ clientId, id }) as MCPConnection;
  expect(
    latestPerApp([row('c3', CIMD), row('c2', 'oac_1'), row('c1', CIMD)]).map(
      ({ id }) => id
    )
  ).toEqual(['c3', 'c2']);
});

it('dates a call by today, yesterday or its day', () => {
  const now = new Date(2026, 11, 2, 15, 0);
  const at = (month: number, day: number, hour: number) =>
    new Date(2026, month, day, hour, 5).toISOString();
  expect(callTime(at(11, 2, 14), now)).toBe(
    m.mcp_activity_today({ time: '14:05' })
  );
  expect(callTime(at(11, 1, 18), now)).toBe(
    m.mcp_activity_yesterday({ time: '18:05' })
  );
  expect(callTime(at(10, 29, 9), now)).toBe('29 Nov, 09:05');
});
