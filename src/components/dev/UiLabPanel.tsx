import { useRouter } from '@tanstack/react-router';
import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { cn } from '@/lib/cn';
import { type Theme, useTheme } from '@/theme/theme';
import {
  type UiLabContentScope,
  type UiLabDensity,
  type UiLabFont,
  type UiLabNoteFont,
  type UiLabRadius,
  type UiLabSelectStyle,
  type UiLabSettingsLayout,
  type UiLabSidebarActive,
  type UiLabToggleStyle,
  type UiLabTypeScale,
  type UiLabWeights,
  useUiLab,
} from './uiLabStore';

function PillRow<T extends string>({
  label,
  options,
  value,
  onChange,
}: {
  label: string;
  options: readonly { label: string; value: T }[];
  value: T;
  onChange: (value: T) => void;
}) {
  return (
    <div className="flex flex-col gap-1">
      <span className="font-medium text-[11px] text-fg-muted">{label}</span>
      <div className="grid auto-cols-fr grid-flow-col gap-0.5 rounded-md bg-page p-0.5">
        {options.map((opt) => {
          const active = opt.value === value;
          return (
            <button
              aria-pressed={active}
              className={cn(
                'truncate rounded-[5px] px-1.5 py-1 text-[11.5px] transition-colors',
                active
                  ? 'bg-surface font-semibold text-fg shadow-xs'
                  : 'text-fg-muted hover:text-fg'
              )}
              key={opt.value}
              onClick={() => onChange(opt.value)}
              type="button"
            >
              {opt.label}
            </button>
          );
        })}
      </div>
    </div>
  );
}

const FONT_OPTS: { label: string; value: UiLabFont }[] = [
  { label: 'Fustat', value: 'fustat' },
  { label: 'GSF', value: 'gsf' },
  { label: 'GSF Soft', value: 'gsf-round' },
];
const NOTE_FONT_OPTS: { label: string; value: UiLabNoteFont }[] = [
  { label: 'GSF Soft', value: 'gsf-round' },
  { label: 'GSF', value: 'gsf' },
  { label: 'Fustat', value: 'fustat' },
  { label: 'System', value: 'system' },
];
const SCOPE_OPTS: { label: string; value: UiLabContentScope }[] = [
  { label: 'All content', value: 'all-content' },
  { label: 'Notes + Chat', value: 'notes-and-chat' },
  { label: 'Notes only', value: 'notes-only' },
];
const WEIGHT_OPTS: { label: string; value: UiLabWeights }[] = [
  { label: 'Calibrated', value: 'calibrated' },
  { label: 'Raw 500–800', value: 'raw' },
];
const TYPE_OPTS: { label: string; value: UiLabTypeScale }[] = [
  { label: 'Calm 400/600', value: 'calm' },
  { label: 'Current 500/800', value: 'current' },
];
const DENSITY_OPTS: { label: string; value: UiLabDensity }[] = [
  { label: '32px', value: '32' },
  { label: '34px', value: '34' },
  { label: '40px', value: '40' },
];
const RADIUS_OPTS: { label: string; value: UiLabRadius }[] = [
  { label: 'Tight', value: 'tight' },
  { label: 'Soft', value: 'soft' },
  { label: 'Pill', value: 'pill' },
];
const SELECT_OPTS: { label: string; value: UiLabSelectStyle }[] = [
  { label: 'Tonal', value: 'tonal' },
  { label: 'Bordered', value: 'soft-box' },
  { label: '224px', value: 'current' },
];
const TOGGLE_OPTS: { label: string; value: UiLabToggleStyle }[] = [
  { label: 'Card', value: 'card-track' },
  { label: 'Pill', value: 'pill-track' },
  { label: 'Tint', value: 'tint-track' },
  { label: 'Black', value: 'current' },
];
const LAYOUT_OPTS: { label: string; value: UiLabSettingsLayout }[] = [
  { label: 'Grouped', value: 'grouped' },
  { label: 'Divided', value: 'divided' },
  { label: 'Flat', value: 'current' },
];
const SIDEBAR_OPTS: { label: string; value: UiLabSidebarActive }[] = [
  { label: 'Dark', value: 'dark' },
  { label: 'Neutral', value: 'neutral' },
  { label: 'Lavender', value: 'tint' },
];
const THEME_OPTS: { label: string; value: Theme }[] = [
  { label: 'Latte', value: 'latte' },
  { label: 'Frappé', value: 'frappe' },
  { label: 'Mocha', value: 'mocha' },
];

const QUICK_ROUTES: {
  label: string;
  params?: Record<string, string>;
  search?: Record<string, string>;
  to: string;
}[] = [
  {
    label: 'Bio Note',
    params: { workspaceId: 'ws_bio' },
    search: { material: 'mat_note_1' },
    to: '/workspaces/$workspaceId',
  },
  {
    label: 'Bio File (.md)',
    params: { workspaceId: 'ws_bio' },
    search: { file: 'f_2' },
    to: '/workspaces/$workspaceId',
  },
  {
    label: 'Bio Quiz',
    params: { workspaceId: 'ws_bio' },
    search: { material: 'qz_1' },
    to: '/workspaces/$workspaceId',
  },
  {
    label: 'Bio Cards',
    params: { workspaceId: 'ws_bio' },
    search: { material: 'dk_1' },
    to: '/workspaces/$workspaceId',
  },
  {
    label: 'Bio Chat',
    params: { workspaceId: 'ws_bio' },
    search: { view: 'chat' },
    to: '/workspaces/$workspaceId',
  },
  { label: 'Settings', search: { tab: 'customizations' }, to: '/settings' },
  { label: 'Workspaces', to: '/' },
  { label: 'To do', to: '/todo' },
];

/** Floating dev panel for toggling Direction A vs Current Capy styles live across
 * every page in the app, including content-dense Notes and Chat prose.
 * Shortcut: Alt+0 flips Direction A <-> Current. */
export default function UiLabPanel() {
  const [open, setOpen] = useState(false);
  const lab = useUiLab();
  const { style, theme, setStyle, setTheme } = useTheme();
  const router = useRouter({ warn: false });

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.altKey && e.key === '0') {
        e.preventDefault();
        lab.applyPreset(lab.preset === 'current' ? 'direction-a' : 'current');
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [lab]);

  const isCurrent = lab.preset === 'current';

  return createPortal(
    <div
      className="pointer-events-auto fixed top-3 right-3 z-10000 flex flex-col items-end gap-1.5 font-sans text-fg max-sm:right-auto max-sm:left-1/2 max-sm:-translate-x-1/2 max-sm:items-center"
      data-ui-lab-panel
    >
      <div className="flex items-center gap-1 rounded-lg border border-overlay-line bg-overlay p-1 shadow-pop">
        <button
          className={cn(
            'rounded-md px-2 py-1 font-semibold text-xs transition-colors',
            isCurrent
              ? 'bg-page text-fg-muted hover:text-fg'
              : 'bg-tint-accent-1 text-tint-accent-1-fg'
          )}
          onClick={() => lab.applyPreset(isCurrent ? 'direction-a' : 'current')}
          title="Quick A/B flip (Alt+0)"
          type="button"
        >
          {isCurrent ? 'Current' : 'Dir A'}
        </button>
        <button
          aria-expanded={open}
          className="rounded-md px-2 py-1 font-semibold text-fg text-xs hover:bg-overlay-hover"
          onClick={() => setOpen((v) => !v)}
          type="button"
        >
          {open ? 'Close Lab' : 'UI Lab'}
        </button>
      </div>

      {open && (
        <div className="max-h-[calc(100dvh-64px)] w-74 max-w-[calc(100vw-24px)] overflow-y-auto rounded-xl border border-overlay-line bg-overlay p-3 shadow-pop">
          <div className="flex flex-col gap-2.5">
            {style !== 'capy' && (
              <div className="flex items-center justify-between gap-2 rounded-md bg-tint-warning px-2.5 py-1.5 text-[11.5px] text-tint-warning-fg">
                <span>Active style is {style}.</span>
                <button
                  className="font-semibold underline"
                  onClick={() => setStyle('capy')}
                  type="button"
                >
                  Switch to Capy
                </button>
              </div>
            )}

            <div className="grid grid-cols-2 gap-1.5">
              <button
                aria-pressed={lab.preset === 'direction-a'}
                className={cn(
                  'rounded-md border px-2 py-1.5 font-semibold text-xs transition-colors',
                  lab.preset === 'direction-a'
                    ? 'border-action-accent bg-tint-accent-1 text-tint-accent-1-fg'
                    : 'border-line bg-surface text-fg hover:bg-surface-hover-bg'
                )}
                onClick={() => lab.applyPreset('direction-a')}
                type="button"
              >
                Dir A (Picked)
              </button>
              <button
                aria-pressed={lab.preset === 'current'}
                className={cn(
                  'rounded-md border px-2 py-1.5 font-semibold text-xs transition-colors',
                  lab.preset === 'current'
                    ? 'border-action bg-action text-action-fg'
                    : 'border-line bg-surface text-fg hover:bg-surface-hover-bg'
                )}
                onClick={() => lab.applyPreset('current')}
                type="button"
              >
                Current Capy
              </button>
            </div>

            <PillRow
              label="Color mode"
              onChange={setTheme}
              options={THEME_OPTS}
              value={theme}
            />

            {/* Content-dense surfaces (Notes, Files, Quizzes, Flashcards, Chat) */}
            <div className="flex flex-col gap-2 rounded-lg border border-divider bg-page/55 p-2">
              <span className="font-semibold text-[10.5px] text-fg-muted uppercase tracking-wider">
                Content · Notes, Files, Quiz, Cards
              </span>
              <PillRow
                label="Reading font"
                onChange={(v) => lab.setKnob('noteFont', v)}
                options={NOTE_FONT_OPTS}
                value={lab.noteFont}
              />
              <PillRow
                label="Apply reading font to"
                onChange={(v) => lab.setKnob('contentScope', v)}
                options={SCOPE_OPTS}
                value={lab.contentScope}
              />
              {(lab.noteFont === 'gsf' || lab.noteFont === 'gsf-round') && (
                <PillRow
                  label="Content GSF weights"
                  onChange={(v) => lab.setKnob('noteWeights', v)}
                  options={WEIGHT_OPTS}
                  value={lab.noteWeights}
                />
              )}
            </div>

            {/* App UI chrome */}
            <PillRow
              label="App UI font"
              onChange={(v) => lab.setKnob('font', v)}
              options={FONT_OPTS}
              value={lab.font}
            />
            {(lab.font === 'gsf' || lab.font === 'gsf-round') && (
              <PillRow
                label="App GSF weights"
                onChange={(v) => lab.setKnob('weights', v)}
                options={WEIGHT_OPTS}
                value={lab.weights}
              />
            )}
            <PillRow
              label="Type scale"
              onChange={(v) => lab.setKnob('typeScale', v)}
              options={TYPE_OPTS}
              value={lab.typeScale}
            />
            <PillRow
              label="Control height (desktop)"
              onChange={(v) => lab.setKnob('density', v)}
              options={DENSITY_OPTS}
              value={lab.density}
            />
            <PillRow
              label="Border radius"
              onChange={(v) => lab.setKnob('radius', v)}
              options={RADIUS_OPTS}
              value={lab.radius}
            />
            <PillRow
              label="Select style"
              onChange={(v) => lab.setKnob('selectStyle', v)}
              options={SELECT_OPTS}
              value={lab.selectStyle}
            />
            <PillRow
              label="Text toggle (Segmented)"
              onChange={(v) => lab.setKnob('toggleStyle', v)}
              options={TOGGLE_OPTS}
              value={lab.toggleStyle}
            />
            <PillRow
              label="Settings rows"
              onChange={(v) => lab.setKnob('settingsLayout', v)}
              options={LAYOUT_OPTS}
              value={lab.settingsLayout}
            />
            <PillRow
              label="2–3 choice settings"
              onChange={(v) => lab.setKnob('settingsToggles', v === 'toggles')}
              options={[
                { label: 'Segmented', value: 'toggles' },
                { label: 'Selects', value: 'selects' },
              ]}
              value={lab.settingsToggles ? 'toggles' : 'selects'}
            />
            <PillRow
              label="Sidebar active tab"
              onChange={(v) => lab.setKnob('sidebarActive', v)}
              options={SIDEBAR_OPTS}
              value={lab.sidebarActive}
            />

            <div className="border-divider border-t pt-2">
              <span className="mb-1 block font-medium text-[11px] text-fg-muted">
                Jump to page (Alt+0 flips Dir A / Current)
              </span>
              <div className="flex flex-wrap gap-1">
                {QUICK_ROUTES.map((r) => (
                  <button
                    className="rounded-md border border-line bg-surface px-2 py-1 font-medium text-[11.5px] text-fg hover:bg-surface-hover-bg"
                    key={r.label}
                    onClick={() =>
                      void router?.navigate({
                        params: r.params as never,
                        search: r.search as never,
                        to: r.to as never,
                      })
                    }
                    type="button"
                  >
                    {r.label}
                  </button>
                ))}
              </div>
            </div>
          </div>
        </div>
      )}
    </div>,
    document.body
  );
}
