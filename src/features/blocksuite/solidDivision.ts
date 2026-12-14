import { html, nothing } from 'lit';
import { NEAR, offLine } from '@/features/solid/catch';
import type { Figure, Projection } from '@/features/solid/figure';
import { freeName, type PlacedMark } from '@/features/solid/form';
import {
  EPS,
  length3,
  pointOf,
  samePlace,
  sub,
  type Vec,
  type Vec3,
} from '@/features/solid/mesh';
import { m } from '@/i18n';
import { numberField, selectField } from './solidFields';
import { rounded } from './solidHandles';

const modes = {
  distance: m.drawing_board_round_depth,
  percent: m.drawing_board_slice_percentage,
  ratio: m.drawing_board_divide_ratio,
};
type Mode = keyof typeof modes;

/** Keep the true 3D fraction on the edge, even when it is foreshortened. */
export function edgeFraction(
  mode: Mode,
  length: number,
  first: number,
  second: number
) {
  if (!(length > 0 && first > 0 && Number.isFinite(first))) return null;
  const t =
    mode === 'ratio'
      ? first / (first + second)
      : first / (mode === 'percent' ? 100 : length);
  if (mode === 'ratio' && !(second > 0)) return null;
  return t * length > EPS && (1 - t) * length > EPS ? t : null;
}

export class EdgeDivision {
  readonly snapshot: string;
  private readonly solid;
  private readonly taken;
  private readonly occupied: Vec3[] = [];
  private readonly choices;
  private mode: Mode = 'ratio';
  private index = -1;
  private reversed = false;
  private first = '';
  private second = '';
  private readonly id = crypto.randomUUID();

  constructor(
    p: Projection,
    figure: Figure,
    marks: PlacedMark[],
    snapshot: string
  ) {
    const { solid } = p;
    this.snapshot = snapshot;
    this.solid = solid;
    this.taken = new Set(figure.names.map((n) => n.text));
    const names = new Map<number, string>();
    for (const { ref, letter, vertex } of solid.corners) {
      const visible = figure.names.find(
        (n) => n.corner?.part === ref.part && n.corner.corner === ref.corner
      );
      names.set(vertex, visible?.text ?? letter);
      this.occupied.push(solid.vertices[vertex]);
    }
    for (const mark of marks)
      if (mark.type === 'point') {
        const at = pointOf(solid, mark.at);
        if (at) this.occupied.push(at);
      }
    this.choices = [...solid.markable.values()].map(({ edge, part }) => {
      const [a, b] = edge.map((i) => solid.parts[part].corners[i]);
      const length = length3(sub(solid.vertices[b], solid.vertices[a]));
      return { a, b, edge, from: names.get(a), length, part, to: names.get(b) };
    });
  }

  private hit(p: Projection, at: Vec) {
    let best = -1,
      near = NEAR;
    for (const [i, { a, b }] of this.choices.entries()) {
      const { off } = offLine(at, [p.points[a], p.points[b]]);
      if (off < near) {
        near = off;
        best = i;
      }
    }
    return best;
  }
  pick(p: Projection, at: Vec) {
    const hit = this.hit(p, at);
    if (hit >= 0) {
      this.index = hit;
      this.reversed = false;
    }
  }
  private get candidate() {
    const choice = this.choices[this.index];
    if (!choice) return null;
    const t = edgeFraction(
      this.mode,
      choice.length,
      Number(this.first),
      Number(this.second)
    );
    if (!t) return null;
    const { edge, part } = choice;
    const at = { edge, part, t: this.reversed ? 1 - t : t };
    const point = pointOf(this.solid, at);
    if (!point) return null;
    return {
      at,
      duplicate: this.occupied.some((q) => samePlace(q, point)),
      point,
    };
  }
  get mark(): PlacedMark | null {
    const c = this.candidate;
    if (!c || c.duplicate) return null;
    return {
      at: c.at,
      id: this.id,
      text: freeName(this.taken, c.at.t === 0.5 ? 'midpoint' : 'point'),
      type: 'point',
    };
  }
  highlight(
    p: Projection,
    pointer: Vec | null,
    stroke: (line: Vec[]) => void,
    dot: (v: Vec, r: number) => void
  ) {
    const edge =
      this.choices[this.index] ??
      (pointer && this.choices[this.hit(p, pointer)]);
    if (!edge) return;
    stroke([p.points[edge.a], p.points[edge.b]]);
    const c = this.candidate;
    if (c && !c.duplicate) dot(p.onScreen(c.point), 5);
  }

  panel(update: () => void, cancel: () => void, apply: () => void) {
    const choice = this.choices[this.index];
    const start = this.reversed ? choice?.to : choice?.from;
    const end = this.reversed ? choice?.from : choice?.to;
    const c = this.candidate;
    const invalid = this.first && (this.mode !== 'ratio' || this.second) && !c;
    const length = choice
      ? m.drawing_board_solid_length_is({ length: rounded(choice.length) })
      : '';
    // A distance's limit is the picked edge's length.
    const limit =
      this.mode === 'distance' && !choice
        ? m.drawing_board_divide_pick()
        : m.drawing_board_divide_invalid({
            limit: this.mode === 'percent' ? '100%' : length,
          });
    const number = (key: 'first' | 'second', name: string) =>
      numberField({
        ariaLabel: name,
        invalid: this.mode === 'ratio' ? m.graph_construct_ratio() : limit,
        min: 0,
        onInput: (value) => {
          this[key] = value;
          update();
        },
        step: 'any',
        value: this[key],
      });
    return html`<div class="capy-solid-panel capy-build" role="group" aria-label=${m.drawing_board_divide()}>
      <div class="capy-reshape-head"><strong>${m.drawing_board_divide()}</strong>
        <button type="button" ?disabled=${!choice} @click=${() => {
          this.reversed = !this.reversed;
          update();
        }}>${m.drawing_board_divide_reverse()}</button></div>
      <label><span>${m.drawing_board_divide_edge()}</span>
        ${selectField({
          ariaLabel: m.drawing_board_divide_edge(),
          onChange: (value) => {
            this.index = Number(value);
            this.reversed = false;
            update();
          },
          options: this.choices.map(({ from, to }, i) => {
            const turned = this.reversed && i === this.index;
            return {
              label: `${turned ? to : from} → ${turned ? from : to}`,
              value: String(i),
            };
          }),
          placeholder: m.drawing_board_divide_pick(),
          value: String(this.index),
        })}</label>
      <label><span>${m.drawing_board_divide_by()}</span>${selectField({
        ariaLabel: m.drawing_board_divide_by(),
        onChange: (value) => {
          this.mode = value as Mode;
          this.first = '';
          this.second = '';
          update();
        },
        options: Object.entries(modes).map(([value, name]) => ({
          label: name(),
          value,
        })),
        value: this.mode,
      })}</label>
      ${
        this.mode === 'ratio'
          ? html`<div class="capy-solid-ratio">${number('first', m.drawing_board_divide_first())}<span>∶</span>${number('second', m.drawing_board_divide_second())}</div>`
          : html`<label><span>${this.mode === 'percent' ? m.drawing_board_slice_percentage() : m.drawing_board_solid_cm()}</span>${number('first', modes[this.mode]())}</label>`
      }
      <div class="capy-reshape-hint" role="status" ?data-blocked=${!!choice && !!(invalid || c?.duplicate)}>
        ${
          choice
            ? c?.duplicate
              ? m.drawing_board_divide_existing()
              : invalid
                ? this.mode === 'ratio'
                  ? m.graph_construct_ratio()
                  : limit
                : c
                  ? m.drawing_board_divide_line_at({
                      end: end ?? '',
                      length,
                      percent: rounded(
                        (this.reversed ? 1 - c.at.t : c.at.t) * 100
                      ),
                      start: start ?? '',
                    })
                  : m.drawing_board_divide_line({
                      end: end ?? '',
                      length,
                      start: start ?? '',
                    })
            : nothing
        }
      </div>
      <div class="capy-build-actions"><button type="button" @click=${cancel}>${m.action_cancel()}</button>
      <button type="button" @click=${apply} ?disabled=${!c || c.duplicate}>${m.action_apply()}</button></div>
    </div>`;
  }
}
