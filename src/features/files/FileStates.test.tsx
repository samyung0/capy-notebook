import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { m } from '@/i18n';
import { FileNotIndexedBanner } from './FileStates';

const strip = (status: 'ready' | 'failed' | 'processing') =>
  renderToStaticMarkup(
    <FileNotIndexedBanner
      file={{ indexed: false, name: 'essay.doc', status }}
    />
  ).replaceAll('&#x27;', "'");

// Only a failed file has a strip (Epo 2026-12-10); a failed file still named
// .doc failed in its conversion.
it('shows a strip only when processing failed', () => {
  expect(strip('failed')).toContain(m.files_convert_failed());
  expect(strip('failed')).toContain('role="alert"');
  expect(strip('ready')).toBe('');
  expect(strip('processing')).toBe('');
});
