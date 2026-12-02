import { expect, it } from 'vitest';
import { m } from '@/i18n';
import { areaOf } from './labels';

// Epo 2026-11-13: grading and paper marking count with quiz writing.
it('puts quiz grading under quiz creation', () => {
  expect(areaOf('quiz').key).toBe('generate');
  expect(areaOf('generate').key).toBe('generate');
  expect(areaOf('system').key).toBe('other');
});

it('gives outside agents their own area', () => {
  expect(areaOf('mcp').label()).toBe(m.billing_surface_mcp());
});
