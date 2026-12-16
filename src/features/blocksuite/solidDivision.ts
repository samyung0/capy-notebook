import { html, nothing } from 'lit';
import {
  faceAt,
  faceName,
  faceRef,
  NEAR,
  offLine,
} from '@/features/solid/catch';
import type { Figure, Projection } from '@/features/solid/figure';
import {
  freeName,
  type PlacedMark,
  type SegmentPoint,
} from '@/features/solid/form';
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

type Choice = {
  a: Vec3;
  b: Vec3;
  from: string;
  to: string;
  length: number;
  part: number;
} & ({ edge: [number, number] } | { segment: string });

export class EdgeDivision {
  readonly snapshot: string;
  private readonly solid;
  private readonly taken;
  private readonly occupied: Vec3[] = [];
  private readonly choices: Choice[];
  private readonly faces;
  private other = -1;
  private inPlane = false;
  private readonly intersect: boolean;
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
    snapshot: string,
    intersect = false
  ) {
    const { solid } = p;
    this.snapshot = snapshot;
    this.intersect = intersect;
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
    this.faces = solid.flats
      .filter((flat) => !solid.faces[flat.face].internal)
      .map((flat, i) => ({
        flat,
        label:
          faceName(p, figure, flat) ??
          m.drawing_board_solid_face_n({ n: i + 1 }),
        ref: faceRef(p, flat),
      }));
    const named = (q: Vec3) => {
      for (const [vertex, text] of names)
        if (samePlace(solid.vertices[vertex], q)) return text;
      for (const mark of marks)
        if (mark.type === 'point') {
          const at = pointOf(solid, mark.at);
          if (at && samePlace(at, q)) return mark.text;
        }
      return '';
    };
    this.choices = intersect
      ? []
      : [...solid.markable.values()].map(({ edge, part }) => {
          const [a, b] = edge.map((i) => solid.parts[part].corners[i]);
          const length = length3(sub(solid.vertices[b], solid.vertices[a]));
          return {
            a: solid.vertices[a],
            b: solid.vertices[b],
            edge,
            from: names.get(a) ?? '',
            length,
            part,
            to: names.get(b) ?? '',
          };
        });
    let n = 0;
    for (const mark of marks) {
      if (mark.type !== 'segment') continue;
      n++;
      const ends = solid.segments?.get(mark.id);
      if (!ends) continue;
      const [a, b] = ends;
      const label = m.drawing_board_planes_segment({ number: n });
      this.choices.push({
        a,
        b,
        from: named(a) || label + ' (1)',
        length: length3(sub(a, b)),
        part: mark.from.part,
        segment: mark.id,
        to: named(b) || label + ' (2)',
      });
    }
    this.inPlane = intersect && this.choices.length === 1;
  }
  private get crossing() {
    const first = this.choices[this.index];
    if (!first || !('segment' in first)) return null;
    const segment = first.segment;
    let at: SegmentPoint;
    if (this.inPlane) {
      const face = this.faces[this.other]?.ref;
      if (!face) return null;
      at = { part: face.part, plane: face.face, segment };
    } else {
      const second = this.choices[this.other];
      if (!second || !('segment' in second)) return null;
      at = { other: second.segment, part: first.part, segment };
    }
    const point = pointOf(this.solid, at);
    return {
      at,
      duplicate: point && this.occupied.some((q) => samePlace(q, point)),
      point,
    };
  }

  private hit(p: Projection, at: Vec) {
    let best = -1,
      near = NEAR;
    for (const [i, { a, b }] of this.choices.entries()) {
      if (this.intersect && i === this.index) continue;
      const { off } = offLine(at, [p.onScreen(a), p.onScreen(b)]);
      if (off < near) {
        near = off;
        best = i;
      }
    }
    return best;
  }
  pick(p: Projection, at: Vec) {
    if (this.intersect && this.index >= 0 && this.inPlane) {
      const face = faceAt(p, at);
      if (face) this.other = this.faces.findIndex((item) => item.flat === face);
      return;
    }
    const hit = this.hit(p, at);
    if (this.intersect && this.index >= 0 && hit >= 0) {
      this.other = hit;
      return;
    }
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
    const { part } = choice;
    const at = {
      ...('edge' in choice
        ? { edge: choice.edge }
        : { segment: choice.segment }),
      part,
      t: this.reversed ? 1 - t : t,
    };
    const point = pointOf(this.solid, at);
    if (!point) return null;
    return {
      at,
      duplicate: this.occupied.some((q) => samePlace(q, point)),
      point,
    };
  }
  get mark(): PlacedMark | null {
    const c = this.intersect ? this.crossing : this.candidate;
    if (!c?.point || c.duplicate) return null;
    return {
      at: c.at,
      id: this.id,
      text: freeName(
        this.taken,
        't' in c.at && c.at.t === 0.5 ? 'midpoint' : 'point'
      ),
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
    stroke([p.onScreen(edge.a), p.onScreen(edge.b)]);
    if (this.intersect) {
      if (this.index < 0) return;
      if (this.inPlane) {
        const face =
          this.faces[this.other]?.flat ?? (pointer && faceAt(p, pointer));
        if (face)
          stroke([...face.corners, face.corners[0]].map((i) => p.points[i]));
      } else {
        const other =
          this.choices[this.other] ??
          (pointer && this.choices[this.hit(p, pointer)]);
        if (other) stroke([p.onScreen(other.a), p.onScreen(other.b)]);
      }
      const q = this.crossing?.point;
      if (q) dot(p.onScreen(q), 5);
      return;
    }
    const c = this.candidate;
    if (c && !c.duplicate) dot(p.onScreen(c.point), 5);
  }

  panel(update: () => void, cancel: () => void, apply: () => void) {
    if (this.intersect) {
      const c = this.crossing;
      const picker = (first: boolean) => {
        const face = !first && this.inPlane;
        const title = first
          ? m.drawing_board_solid_first_line()
          : face
            ? m.drawing_board_solid_target_plane()
            : m.drawing_board_solid_second_line();
        return html`<label><span>${title}</span>${selectField({
          ariaLabel: title,
          onChange: (v) => {
            if (first) {
              this.index = Number(v);
              this.other = -1;
            } else this.other = Number(v);
            update();
          },
          options: face
            ? this.faces.map(({ label }, i) => ({ label, value: String(i) }))
            : this.choices.flatMap(({ from, to }, i) =>
                !first && i === this.index
                  ? []
                  : [{ label: from + ' → ' + to, value: String(i) }]
              ),
          placeholder: face
            ? m.drawing_board_solid_pick_plane()
            : m.drawing_board_solid_pick_line(),
          value: String(first ? this.index : this.other),
        })}</label>`;
      };
      return html`<div class="capy-solid-panel capy-build" role="group" aria-label=${m.drawing_board_solid_intersection()}>
        <label><span>${m.drawing_board_solid_intersection()}</span>${selectField(
          {
            ariaLabel: m.drawing_board_solid_intersection(),
            onChange: (v) => {
              this.inPlane = v === 'plane';
              this.other = -1;
              update();
            },
            options: [
              { label: m.drawing_board_solid_cross(), value: 'cross' },
              { label: m.drawing_board_solid_through(), value: 'plane' },
            ],
            value: this.inPlane ? 'plane' : 'cross',
          }
        )}</label>
        ${picker(true)}${this.index < 0 ? nothing : picker(false)}
        <div role="status" class="capy-reshape-hint" ?data-blocked=${!!c && (!c.point || c.duplicate)}>${c ? (c.point ? (c.duplicate ? m.drawing_board_divide_existing() : nothing) : m.drawing_board_solid_no_cross()) : this.index >= 0 && this.inPlane ? m.drawing_board_solid_pick_plane() : m.drawing_board_solid_pick_line()}</div>
        <div class="capy-build-actions"><button type="button" @click=${cancel}>${m.action_cancel()}</button><button type="button" ?disabled=${!c?.point || c.duplicate} @click=${apply}>${m.action_apply()}</button></div>
      </div>`;
    }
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
