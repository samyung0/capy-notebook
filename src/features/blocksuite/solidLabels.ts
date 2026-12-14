import { html, nothing } from 'lit';
import { live } from 'lit/directives/live.js';
import { catchEdge, faceRef, frontFace } from '@/features/solid/catch';
import type { Projection, Vec } from '@/features/solid/figure';
import {
  SOLID_TEXT_MAX,
  type SolidMark,
  type TextAt,
} from '@/features/solid/form';
import { m } from '@/i18n';

export type Placement = 'auto' | 'free' | 'edge' | 'face';
export type Labelled = Extract<
  SolidMark,
  { type: 'angle' | 'faceAngle' | 'lineFace' | 'text' }
>;

export function textAnchor(
  p: Projection,
  mode: Placement,
  at: Vec
): TextAt | null {
  if (mode === 'edge') {
    const ref = catchEdge(p, at)?.ref;
    return ref && !('corner' in ref) ? ref : null;
  }
  if (mode === 'face') {
    const hit = frontFace(p, at);
    return hit ? { ...faceRef(p, hit.flat), ...hit.place } : null;
  }
  const frame = p.frame;
  if (frame.w <= 0 || frame.h <= 0) return null;
  const x = (at[0] - frame.x) / frame.w;
  const y = (at[1] - frame.y) / frame.h;
  return {
    part: 0,
    x: Math.min(1, Math.max(0, x)),
    y: Math.min(1, Math.max(0, y)),
  };
}

const placeNames = {
  auto: m.drawing_board_label_auto,
  edge: m.drawing_board_label_edge,
  face: m.drawing_board_label_face,
  free: m.drawing_board_label_free,
};

function placements(form: Projection['form']) {
  const base = form[0];
  return base.kind === 'sphere'
    ? (['free'] as const)
    : (['free', 'edge', 'face'] as const);
}
export function placementRows(
  form: Projection['form'],
  mode: Placement,
  move: boolean,
  set: (next: Placement) => void
) {
  const modes: Placement[] = move
    ? [...placements(form)]
    : ['auto', ...placements(form)];
  return html`<label><span>${m.drawing_board_label_place()}</span>
    <select @change=${(e: Event) => set((e.target as HTMLSelectElement).value as Placement)}>
    ${modes.map((value) => html`<option value=${value} .selected=${live(mode === value)}>${placeNames[value]()}</option>`)}
    </select></label>
    ${
      mode === 'auto'
        ? nothing
        : html`<div role="status" class="capy-reshape-hint">${{
            edge: m.drawing_board_label_edge_help,
            face: m.drawing_board_label_face_help,
            free: m.drawing_board_label_free_help,
          }[mode]()}</div>`
    }`;
}

export function labelEditor(
  form: Projection['form'],
  mark: Labelled,
  write: (value: string) => void,
  move: (placement: Placement) => void
) {
  const angle = mark.type !== 'text';
  return html`
  <label class="capy-solid-label-field">
    <span>${angle ? m.drawing_board_angle_label() : m.drawing_board_label_text()}</span>
    <input type="text" maxlength=${SOLID_TEXT_MAX} .value=${mark.text}
      @change=${(event: Event) => {
        const field = event.target as HTMLInputElement;
        const next = field.value.trim();
        if (next !== mark.text) write(next);
        field.value = next;
      }}
      @keydown=${(event: KeyboardEvent) => {
        if (event.key === 'Enter' && !event.isComposing)
          (event.target as HTMLInputElement).blur();
      }}/>
  </label>
  ${
    angle
      ? html`<div class="capy-angle-symbols">
    ${['θ', 'α', 'β', 'γ', 'δ', 'φ'].map(
      (letter) => html`<button type="button"
      @pointerdown=${(event: PointerEvent) => event.preventDefault()}
      @click=${(event: Event) => {
        const field = (event.currentTarget as HTMLElement)
          .closest('.capy-solid-panel')
          ?.querySelector<HTMLInputElement>('.capy-solid-label-field input');
        if (field) field.value = letter;
        if (letter !== mark.text) write(letter);
      }}>${letter}</button>`
    )}
  </div>`
      : placements(form).map(
          (value) => html`<button type="button" class="capy-solid-add-button"
  @click=${() => move(value)}>${value === 'free' ? m.drawing_board_label_move() : placeNames[value]()}</button>`
        )
  }`;
}
