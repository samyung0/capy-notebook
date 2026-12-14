import { createContext, useContext } from 'react';
import type { FrostPanel, PageFrame } from '@/api/types';

export type Style = 'capy' | 'flat';
export type Radius = 'normal' | 'pill';
export type Theme = 'latte' | 'mocha' | 'frappe';

export const RADII: readonly Radius[] = ['normal', 'pill'];

/** Labels live with the picker (StyleChooser), so the Office runtime that
 * reads this list does not pull in the message catalogue. */
export const STYLES: {
  value: Style;
  supportedThemes: Theme[];
}[] = [
  { supportedThemes: ['latte', 'frappe', 'mocha'], value: 'capy' },
  { supportedThemes: ['latte', 'frappe', 'mocha'], value: 'flat' },
];

export const THEMES: {
  value: Theme;
  label: string;
  isDark: boolean;
}[] = [
  { isDark: false, label: 'Latte', value: 'latte' },
  { isDark: true, label: 'Frappé', value: 'frappe' },
  { isDark: true, label: 'Mocha', value: 'mocha' },
];

/** Frappé uses the slate card tone to stand apart from Mocha at swatch size. */
export const THEME_SWATCHES: Record<Theme, string> = {
  frappe: '#2f3e52',
  latte: '#f5f6f8',
  mocha: '#0d1219',
};

interface ThemeState {
  isDark: boolean;
  /** The painted page frame (pageFrame.ts); kept on this device. */
  pageFrame: PageFrame;
  radius: Radius;
  setPageFrame: (frame: PageFrame) => void;
  setRadius: (r: Radius) => void;
  setStyle: (m: Style) => void;
  setTheme: (t: Theme) => void;
  style: Style;
  theme: Theme;
}

export const ThemeContext = createContext<ThemeState | null>(null);

export function useTheme(): ThemeState {
  const ctx = useContext(ThemeContext);
  if (!ctx) throw new Error('useTheme must be used within ThemeProvider');
  return ctx;
}

/** Inside a panel frosted over the page frame. Popups portal out of the
 * panel, out of reach of the stylesheet's `[data-frosted]`, so floating
 * toolbars read this instead; dialogs reset it, being opaque. */
export const FrostedSurface = createContext(false);

/** Choosing None suspends frost without losing the selected panels. */
export function useFrosted(panel: FrostPanel | undefined): boolean {
  const frame = useContext(ThemeContext)?.pageFrame;
  return (
    !!panel &&
    !!frame &&
    frame.pattern !== 'none' &&
    frame.frosted.includes(panel)
  );
}
