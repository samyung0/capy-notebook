import { html, nothing } from 'lit';
import { live } from 'lit/directives/live.js';
import {
  newPartId,
  type PlacedMark,
  type SectionAt,
  SOLID_SIZE_MIN,
  type SolidBase,
  type SolidForm,
  type SolidKind,
} from '@/features/solid/form';
import { type Solid, solidOf } from '@/features/solid/mesh';
import { sectionRange } from '@/features/solid/roundSection';
import { m } from '@/i18n';
import { rounded } from './solidHandles';

type SectionMark = Extract<PlacedMark, { type: 'section' }>;
type Result = 'outline' | 'base' | 'far';

// A horizontal trim leaves an ordinary editable preset. Never round a
// small result up to the minimum size or leave a stale stacked part.
export function roundHalf(
  base: SolidBase,
  t: number,
  keepBase: boolean,
  id: string
): SolidBase | null {
  if (!(t > 0 && t < 1)) return null;
  if (
    base.kind !== 'cone' &&
    base.kind !== 'frustum' &&
    base.kind !== 'cylinder'
  )
    return null;
  const h = keepBase ? base.h * t : base.h - base.h * t;
  if (!(h >= SOLID_SIZE_MIN && h < base.h)) return null;
  if (base.kind === 'cylinder') return { ...base, h, id };
  const top = base.kind === 'frustum' ? base.t : 0;
  const radius = base.r + (top - base.r) * t;
  if (radius < SOLID_SIZE_MIN) return null;
  if (!keepBase && base.kind === 'cone')
    return { h, id, kind: 'cone', r: radius };
  return {
    h,
    id,
    kind: 'frustum',
    r: keepBase ? base.r : radius,
    t: keepBase ? radius : top,
  };
}

export class RoundCut {
  private part: number;
  private tilt: string;
  private bearing: string;
  private ratio: number;
  private typed?: { unit: 'distance' | 'percent'; value: string };
  private result: Result = 'outline';
  private shaded: boolean;
  private readonly id: string;
  private readonly partId = newPartId();

  private readonly form: SolidForm;
  private readonly solid: Solid;
  readonly snapshot: string;
  private readonly editing: boolean;

  constructor(form: SolidForm, snapshot: string, editing?: SectionMark) {
    this.form = form;
    this.solid = solidOf(form);
    this.snapshot = snapshot;
    this.editing = !!editing;
    this.id = editing?.id ?? crypto.randomUUID();
    this.part = editing?.at.part ?? 0;
    this.tilt = String(editing?.at.tilt ?? 0);
    this.bearing = String(editing?.at.bearing ?? 0);
    this.ratio = editing?.at.t ?? 0.5;
    this.shaded = editing?.shaded ?? false;
  }

  private get at(): SectionAt | null {
    const tilt = Number(this.tilt),
      bearing = Number(this.bearing);
    if (
      !this.tilt ||
      !this.bearing ||
      !(
        tilt >= 0 &&
        tilt <= 90 &&
        bearing >= -180 &&
        bearing <= 180 &&
        this.ratio > 0 &&
        this.ratio < 1
      )
    )
      return null;
    return { bearing, part: this.part, t: this.ratio, tilt };
  }

  private get canTrim() {
    const kind = this.form[0].kind;
    return (
      !this.editing &&
      this.form.length === 1 &&
      this.tilt !== '' &&
      Number(this.tilt) === 0 &&
      (kind === 'cone' || kind === 'cylinder' || kind === 'frustum')
    );
  }
  get kept() {
    return this.at && this.canTrim && this.result !== 'outline'
      ? roundHalf(this.form[0], this.ratio, this.result === 'base', this.partId)
      : null;
  }
  get mark(): SectionMark | null {
    const at = this.at;
    return at && this.result === 'outline'
      ? { at, id: this.id, shaded: this.shaded, type: 'section' }
      : null;
  }

  panel(
    kindName: (kind: SolidKind) => string,
    marked: boolean,
    refresh: () => void,
    cancel: () => void,
    apply: () => void
  ) {
    const tilted = Number(this.tilt) !== 0;
    const span = sectionRange(this.solid, this.part, Number(this.tilt))?.span;
    if (span === undefined) return nothing;
    const updateAngle = (value: string) => {
      this.tilt = value;
      if (
        value !== '' &&
        Number(value) === 0 &&
        (!this.bearing || Math.abs(Number(this.bearing)) > 180)
      )
        this.bearing = '0';
      this.result = 'outline';
      this.typed = undefined;
      refresh();
    };
    const number = (
      label: string,
      value: string,
      min: number,
      max: number,
      set: (v: string) => void,
      disabled = false
    ) => html`<label><span>${label}</span>
    <input type="number" step="any" min=${min} max=${max} ?disabled=${disabled} .value=${live(value)} @input=${(e: Event) => set((e.target as HTMLInputElement).value)}/></label>`;
    const position = (
      unit: 'distance' | 'percent',
      label: string,
      max: number
    ) => {
      const value =
        this.typed?.unit === unit
          ? this.typed.value
          : Number.isFinite(this.ratio)
            ? rounded(max * this.ratio)
            : '';
      return number(label, value, 0, max, (v) => {
        this.typed = { unit, value: v };
        this.ratio = v ? Number(v) / max : Number.NaN;
        refresh();
      });
    };
    const valid = !!(this.kept || this.mark);
    const help = this.at
      ? valid
        ? this.result !== 'outline' && marked
          ? m.drawing_board_build_marks()
          : tilted
            ? m.drawing_board_round_tilted({ span: rounded(span) })
            : m.drawing_board_round_help({ span: rounded(span) })
        : m.drawing_board_round_size({ min: SOLID_SIZE_MIN })
      : m.drawing_board_round_invalid();
    return html`
    <div class="capy-solid-panel capy-reshape capy-build" data-slice data-round-cut>
      <strong>${this.editing ? m.drawing_board_round_edit() : m.drawing_board_build_cross_section()}</strong>
      ${
        this.form.length > 1
          ? html`<label>${m.drawing_board_round_part()}
        <select @change=${(e: Event) => {
          this.part = (e.target as HTMLSelectElement).selectedIndex;
          this.typed = undefined;
          refresh();
        }}>${this.form.map((part, i) => html`<option .selected=${live(i === this.part)}>${i + 1} · ${kindName(part.kind)}</option>`)}</select></label>`
          : nothing
      }
      <div class="capy-build-actions">
        <button type="button" aria-pressed=${this.tilt !== '' && !tilted} @click=${() => updateAngle('0')}>${m.drawing_board_round_horizontal()}</button>
        <button type="button" aria-pressed=${Number(this.tilt) === 90} @click=${() => updateAngle('90')}>${m.drawing_board_round_vertical()}</button>
      </div>
      <div class="capy-round-numbers">
        ${number(m.drawing_board_round_tilt(), this.tilt, 0, 90, updateAngle)}
        ${number(
          m.drawing_board_round_bearing(),
          this.bearing,
          -180,
          180,
          (v) => {
            this.bearing = v;
            refresh();
          },
          !tilted
        )}
        ${position('distance', tilted ? m.drawing_board_round_depth() : m.drawing_board_solid_height(), span)}
        ${position('percent', m.drawing_board_slice_percentage(), 100)}
      </div>
      <input type="range" min="1" max="99" step="1" class="capy-fold-range" aria-label=${m.drawing_board_slice_position()} .value=${live(String(Math.round(this.ratio * 100)))} @input=${(
        e: Event
      ) => {
        this.typed = undefined;
        this.ratio = (e.target as HTMLInputElement).valueAsNumber / 100;
        refresh();
      }}/>
      ${
        this.canTrim
          ? html`<label>${m.drawing_board_round_result()}
        <select @change=${(e: Event) => {
          this.result = (e.target as HTMLSelectElement).value as Result;
          refresh();
        }}>
          <option value="outline" .selected=${live(this.result === 'outline')}>${m.drawing_board_build_outline()}</option>
          <option value="base" .selected=${live(this.result === 'base')}>${m.drawing_board_slice_near()}</option>
          <option value="far" .selected=${live(this.result === 'far')}>${m.drawing_board_slice_far()}</option>
        </select></label>`
          : nothing
      }
      <label>${m.drawing_board_shade_section()}<input type="checkbox" ?disabled=${this.result !== 'outline'} .checked=${live(this.shaded && this.result === 'outline')} @change=${(
        e: Event
      ) => {
        this.shaded = (e.target as HTMLInputElement).checked;
        refresh();
      }}/></label>
      <div role="status" class="capy-reshape-hint" ?data-blocked=${!valid}>${help}</div>
      <div class="capy-build-actions">
        <button type="button" @click=${cancel}>${m.action_cancel()}</button>
        <button type="button" data-primary ?disabled=${!valid} @click=${apply}>${m.action_apply()}</button>
      </div>
    </div>`;
  }
}
