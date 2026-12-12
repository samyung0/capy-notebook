import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';
import { ThemeProvider } from './ThemeProvider';
import { useTheme } from './theme';

// index.html's inline classic scripts; the theme one reads the saved theme.
const INLINE_SCRIPTS = /<script>([\s\S]*?)<\/script>/g;

afterEach(() => vi.unstubAllGlobals());

function CurrentTheme() {
  const { isDark, radius, style, theme } = useTheme();
  return <span>{`${style}:${radius}:${theme}:${isDark}`}</span>;
}

it.each(['macchiato', 'frappe'])(
  'keeps saved %s dark before and after React loads',
  (saved) => {
    const values = new Map([['capy.theme', saved]]);
    const localStorage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
    };
    const root = {
      classList: { add: vi.fn() },
      dataset: {} as Record<string, string>,
    };
    const html = readFileSync('index.html', 'utf8');
    const script = [...html.matchAll(INLINE_SCRIPTS)]
      .map((match) => match[1])
      .find((body) => body.includes('capy.theme'));
    expect(script).toBeDefined();
    runInNewContext(script!, {
      document: { documentElement: root },
      localStorage,
      matchMedia: () => ({ matches: false }),
    });
    expect(root.dataset.theme).toBe('frappe');
    expect(root.dataset.style).toBe('capy');
    expect(root.dataset.radius).toBe('normal');
    expect(root.classList.add).toHaveBeenCalledWith('dark');
    expect(values.get('capy.theme')).toBe('frappe');

    // The provider also handles entry points without the app's initial script.
    values.set('capy.theme', saved);
    vi.stubGlobal('localStorage', localStorage);
    expect(
      renderToStaticMarkup(
        <ThemeProvider>
          <CurrentTheme />
        </ThemeProvider>
      )
    ).toContain('capy:normal:frappe:true');
    expect(values.get('capy.theme')).toBe('frappe');
  }
);

it.each(['index.html', 'share.html', 'summary.html'])(
  'applies Flat before paint in %s and on boot without changing the corner preference',
  (entry) => {
    const values = new Map([
      ['capy.style', 'flat'],
      ['capy.radius', 'pill'],
      ['capy.noteFont', 'gsf'],
    ]);
    const localStorage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
    };
    const root = {
      classList: { add: vi.fn() },
      dataset: {} as Record<string, string>,
    };
    const html = readFileSync(entry, 'utf8');
    const script = [...html.matchAll(INLINE_SCRIPTS)]
      .map((match) => match[1])
      .find((body) => body.includes('capy.theme'));
    runInNewContext(script!, {
      document: { documentElement: root },
      localStorage,
      matchMedia: () => ({ matches: false }),
    });
    expect(root.dataset.style).toBe('flat');
    expect(root.dataset.radius).toBe('pill');
    // Only the app and the shared note entry render notes.
    if (entry !== 'summary.html') expect(root.dataset.noteFont).toBe('gsf');

    // ThemeProvider reads the same keys when booted without the head script.
    vi.stubGlobal('localStorage', localStorage);
    expect(
      renderToStaticMarkup(
        <ThemeProvider>
          <CurrentTheme />
        </ThemeProvider>
      )
    ).toContain('flat:pill:latte:false');
  }
);
