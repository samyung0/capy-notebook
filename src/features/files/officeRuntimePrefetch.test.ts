import type { Rollup } from 'vite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { officePrefetchList } from '../../../vite-office-prefetch';

const chunk = (
  fileName: string,
  modules: string[],
  more: {
    css?: string[];
    assets?: string[];
    imports?: string[];
    name?: string;
  } = {}
) => ({
  fileName,
  imports: more.imports ?? [],
  isEntry: !!more.name,
  modules: Object.fromEntries(modules.map((id) => [id, {}])),
  name: more.name ?? fileName,
  type: 'chunk',
  viteMetadata: {
    importedAssets: new Set(more.assets ?? []),
    importedCss: new Set(more.css ?? []),
  },
});

describe("the Office frame's files the build lists", () => {
  it("has the frame's boot, then a deck viewer's code, engine and faces past it", () => {
    // The viewer imports a boot module that names the XLSX editor's engine.
    const bundle = Object.fromEntries(
      [
        chunk('assets/officeRuntime-a.js', ['/w/office-runtime.html'], {
          assets: ['assets/xlsx_wasm_bg-x.wasm'],
          css: ['assets/officeRuntime-a.css'],
          imports: ['assets/react-b.js'],
          name: 'officeRuntime',
        }),
        chunk('assets/react-b.js', ['/w/node_modules/react/index.js']),
        chunk(
          'assets/PptxViewer-c.js',
          ['/w/src/office-runtime/PptxViewer.tsx'],
          {
            assets: [
              'assets/pptx_view_wasm_bg-d.wasm',
              'assets/CapySansLatin-Regular-e.ttf',
              'assets/CapySansLatin-Bold-f.ttf',
              'assets/CapySansLatin-Italic-g.ttf',
              'assets/LiberationSans-Regular-h.ttf',
            ],
            imports: ['assets/officeRuntime-a.js', 'assets/react-b.js'],
          }
        ),
      ].map((each) => [each.fileName, each])
    ) as unknown as Rollup.OutputBundle;
    expect(officePrefetchList(bundle)).toEqual({
      boot: [
        '/assets/officeRuntime-a.js',
        '/assets/officeRuntime-a.css',
        '/assets/react-b.js',
      ],
      pptx: [
        '/assets/PptxViewer-c.js',
        '/assets/pptx_view_wasm_bg-d.wasm',
        '/assets/CapySansLatin-Regular-e.ttf',
        '/assets/CapySansLatin-Bold-f.ttf',
      ],
    });
  });
});

describe('prefetching the Office frame', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('fetches each listed file once, credentialed and no-cors as the frame asks for it', async () => {
    const list = JSON.stringify({
      boot: ['/assets/officeRuntime-a.js'],
      pptx: ['/assets/pptx_view_wasm_bg-d.wasm'],
    });
    vi.stubGlobal('document', {
      getElementById: (id: string) =>
        id === 'office-prefetch' ? { textContent: list } : null,
    });
    vi.stubGlobal('window', { location: { origin: 'https://app.test' } });
    const fetch = vi.fn((_url: URL, _init: RequestInit) =>
      Promise.resolve(new Response())
    );
    vi.stubGlobal('fetch', fetch);
    const { prefetchOfficeRuntime } = await import('./officeRuntimePrefetch');
    prefetchOfficeRuntime(false, 'low');
    prefetchOfficeRuntime(true);
    const origin =
      import.meta.env.VITE_OFFICE_RUNTIME_ORIGIN || 'https://app.test';
    expect(fetch.mock.calls.map(([url, init]) => [String(url), init])).toEqual([
      [
        new URL('/assets/officeRuntime-a.js', origin).href,
        { credentials: 'include', mode: 'no-cors', priority: 'low' },
      ],
      [
        new URL('/assets/pptx_view_wasm_bg-d.wasm', origin).href,
        { credentials: 'include', mode: 'no-cors', priority: 'auto' },
      ],
    ]);
  });
});
