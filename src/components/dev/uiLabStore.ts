import { create } from 'zustand';

export type UiLabPreset = 'direction-a' | 'current' | 'custom';
export type UiLabFont = 'gsf' | 'gsf-round' | 'fustat';
export type UiLabWeights = 'calibrated' | 'raw';
export type UiLabTypeScale = 'calm' | 'current';
export type UiLabDensity = '32' | '34' | '40';
export type UiLabRadius = 'tight' | 'soft' | 'pill';
export type UiLabSelectStyle = 'tonal' | 'soft-box' | 'current';
export type UiLabToggleStyle =
  | 'card-track'
  | 'pill-track'
  | 'tint-track'
  | 'current';
export type UiLabSettingsLayout = 'grouped' | 'divided' | 'current';
export type UiLabSidebarActive = 'dark' | 'neutral' | 'tint';

export interface UiLabKnobs {
  density: UiLabDensity;
  font: UiLabFont;
  radius: UiLabRadius;
  selectStyle: UiLabSelectStyle;
  settingsLayout: UiLabSettingsLayout;
  settingsToggles: boolean;
  sidebarActive: UiLabSidebarActive;
  toggleStyle: UiLabToggleStyle;
  typeScale: UiLabTypeScale;
  weights: UiLabWeights;
}

export interface UiLabState extends UiLabKnobs {
  applyPreset: (preset: 'direction-a' | 'current') => void;
  preset: UiLabPreset;
  setKnob: <K extends keyof UiLabKnobs>(key: K, value: UiLabKnobs[K]) => void;
}

const STORAGE_KEY = 'capy.uiLab.v1';

/** Direction A (Google Calm) tuned with tighter border radii and dark active sidebar. */
export const DIRECTION_A_KNOBS: UiLabKnobs = {
  density: '32',
  font: 'gsf',
  radius: 'tight',
  selectStyle: 'tonal',
  settingsLayout: 'grouped',
  settingsToggles: true,
  sidebarActive: 'dark',
  toggleStyle: 'card-track',
  typeScale: 'calm',
  weights: 'calibrated',
};

/** Exact current Capy baseline from main. */
export const CURRENT_CAPY_KNOBS: UiLabKnobs = {
  density: '40',
  font: 'fustat',
  radius: 'tight',
  selectStyle: 'current',
  settingsLayout: 'current',
  settingsToggles: false,
  sidebarActive: 'dark',
  toggleStyle: 'current',
  typeScale: 'current',
  weights: 'raw',
};

function applyToDocument(knobs: UiLabKnobs, preset: UiLabPreset) {
  if (typeof document === 'undefined') return;
  const { dataset } = document.documentElement;
  dataset.uiPreset = preset;
  dataset.uiFont = knobs.font;
  dataset.uiWeights = knobs.weights;
  dataset.uiTypescale = knobs.typeScale;
  dataset.uiDensity = knobs.density;
  dataset.uiRadius = knobs.radius;
  dataset.uiSelect = knobs.selectStyle;
  dataset.uiToggle = knobs.toggleStyle;
  dataset.uiSettings = knobs.settingsLayout;
  dataset.uiSidebar = knobs.sidebarActive;
}

function loadInitial(): { knobs: UiLabKnobs; preset: UiLabPreset } {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<UiLabKnobs> & {
        preset?: UiLabPreset;
      };
      const knobs: UiLabKnobs = {
        density:
          parsed.density === '32' ||
          parsed.density === '34' ||
          parsed.density === '40'
            ? parsed.density
            : DIRECTION_A_KNOBS.density,
        font:
          parsed.font === 'gsf' ||
          parsed.font === 'gsf-round' ||
          parsed.font === 'fustat'
            ? parsed.font
            : DIRECTION_A_KNOBS.font,
        radius:
          parsed.radius === 'tight' ||
          parsed.radius === 'soft' ||
          parsed.radius === 'pill'
            ? parsed.radius
            : DIRECTION_A_KNOBS.radius,
        selectStyle:
          parsed.selectStyle === 'tonal' ||
          parsed.selectStyle === 'soft-box' ||
          parsed.selectStyle === 'current'
            ? parsed.selectStyle
            : DIRECTION_A_KNOBS.selectStyle,
        settingsLayout:
          parsed.settingsLayout === 'grouped' ||
          parsed.settingsLayout === 'divided' ||
          parsed.settingsLayout === 'current'
            ? parsed.settingsLayout
            : DIRECTION_A_KNOBS.settingsLayout,
        settingsToggles:
          typeof parsed.settingsToggles === 'boolean'
            ? parsed.settingsToggles
            : DIRECTION_A_KNOBS.settingsToggles,
        sidebarActive:
          parsed.sidebarActive === 'dark' ||
          parsed.sidebarActive === 'neutral' ||
          parsed.sidebarActive === 'tint'
            ? parsed.sidebarActive
            : DIRECTION_A_KNOBS.sidebarActive,
        toggleStyle:
          parsed.toggleStyle === 'card-track' ||
          parsed.toggleStyle === 'pill-track' ||
          parsed.toggleStyle === 'tint-track' ||
          parsed.toggleStyle === 'current'
            ? parsed.toggleStyle
            : DIRECTION_A_KNOBS.toggleStyle,
        typeScale:
          parsed.typeScale === 'calm' || parsed.typeScale === 'current'
            ? parsed.typeScale
            : DIRECTION_A_KNOBS.typeScale,
        weights:
          parsed.weights === 'calibrated' || parsed.weights === 'raw'
            ? parsed.weights
            : DIRECTION_A_KNOBS.weights,
      };
      const preset: UiLabPreset =
        parsed.preset === 'direction-a' ||
        parsed.preset === 'current' ||
        parsed.preset === 'custom'
          ? parsed.preset
          : 'direction-a';
      return { knobs, preset };
    }
  } catch {
    // ignore storage errors
  }
  return { knobs: DIRECTION_A_KNOBS, preset: 'direction-a' };
}

function save(knobs: UiLabKnobs, preset: UiLabPreset) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...knobs, preset }));
  } catch {
    // ignore storage errors
  }
}

const initial = loadInitial();
applyToDocument(initial.knobs, initial.preset);

export const useUiLab = create<UiLabState>((set, get) => ({
  ...initial.knobs,
  applyPreset: (preset) => {
    const knobs = preset === 'current' ? CURRENT_CAPY_KNOBS : DIRECTION_A_KNOBS;
    applyToDocument(knobs, preset);
    save(knobs, preset);
    set({ ...knobs, preset });
  },
  preset: initial.preset,
  setKnob: (key, value) => {
    const state = get();
    const nextKnobs: UiLabKnobs = {
      density: state.density,
      font: state.font,
      radius: state.radius,
      selectStyle: state.selectStyle,
      settingsLayout: state.settingsLayout,
      settingsToggles: state.settingsToggles,
      sidebarActive: state.sidebarActive,
      toggleStyle: state.toggleStyle,
      typeScale: state.typeScale,
      weights: state.weights,
      [key]: value,
    };
    applyToDocument(nextKnobs, 'custom');
    save(nextKnobs, 'custom');
    set({ ...nextKnobs, preset: 'custom' });
  },
}));
