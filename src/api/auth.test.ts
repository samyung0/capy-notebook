import { expect, it } from 'vitest';
import { authHeaders, holdAuthTokens, setAuthTokenGetter } from './auth';

// A page drawn before Clerk answers sends its requests with Clerk's token once
// Clerk has one (2026-10-18).
it('holds requests until Clerk hands over its token getter', async () => {
  holdAuthTokens();
  const headers = authHeaders();
  setAuthTokenGetter(() => Promise.resolve('token'));
  expect((await headers).Authorization).toBe('Bearer token');
});
