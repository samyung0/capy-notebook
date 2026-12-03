import { parseHTML } from 'linkedom';
import { expect, it } from 'vitest';
import { clerkScriptCode } from '../../../vite-clerk-script';

const SRC =
  'https://clerk.example.com/npm/@clerk/clerk-js@6.49.0/dist/clerk.browser.js';

// 2026-12-03: a visitor with a session starts clerk-js with the document, at
// the exact version, in the tag Clerk's loader adopts.
it('starts clerk-js for a visitor whose Clerk cookies show a session', () => {
  const { document } = parseHTML('<!doctype html><html><head></head></html>');
  Object.defineProperty(document, 'cookie', {
    value: '__client_uat=0; __client_uat_Ab12=1764700000',
  });
  new Function('document', clerkScriptCode(SRC, 'pk_live_key'))(document);

  const script = document.querySelector('script[data-clerk-js-script]');
  expect(script?.getAttribute('src')).toBe(SRC);
  expect(script?.getAttribute('data-clerk-publishable-key')).toBe(
    'pk_live_key'
  );
});
