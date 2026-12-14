import { html, nothing, type TemplateResult } from 'lit';
import { live } from 'lit/directives/live.js';
import { degreesText, lengthText } from '@/features/graph/measure';
import { faceAt, faceRef, NEAR, offLine } from '@/features/solid/catch';
import {
  degreesAt,
  type Figure,
  type Projection,
  perpendicularToLine,
  planeBend,
} from '@/features/solid/figure';
import {
  type FaceRef,
  MARK_PARTS_MAX,
  type PlacedMark,
  type PointRef,
  storedMark,
} from '@/features/solid/form';
import {
  flatOf,
  pointOf,
  samePlace,
  type Vec,
  type Vec3,
} from '@/features/solid/mesh';
import { type PlaneSource, planeMark } from '@/features/solid/planeMarks';
import { m } from '@/i18n';

const modes = {
  faceAngle: [
    m.drawing_board_planes_dihedral,
    m.drawing_board_planes_first,
    m.drawing_board_planes_bend_help,
  ],
  foot: [
    m.drawing_board_build_perpendicular,
    m.drawing_board_solid_point,
    m.drawing_board_planes_foot_help,
  ],
  lineFace: [
    m.drawing_board_planes_line_plane,
    m.drawing_board_planes_line,
    m.drawing_board_planes_line_help,
  ],
};
type Mode = keyof typeof modes;
type GuidedAngle = Exclude<Mode, 'foot'> | 'planeAngle';
const prompts = [
  m.drawing_board_planes_start,
  m.drawing_board_planes_end,
  m.drawing_board_planes_point_one,
  m.drawing_board_planes_point_two,
];
type NamedPoint = { label: string; at: Vec3; ref: PointRef };

/** Find a non-coplanar set without enumerating point quadruples. */
function spansSpace(points: NamedPoint[]) {
  if (points.length < 4) return false;
  const a = points[0].at;
  const b = points.find((p) => !samePlace(a, p.at))?.at;
  if (!b) return false;
  const c = points.find((p) => perpendicularToLine(a, b, p.at))?.at;
  return c && points.some((p) => planeBend(a, b, c, p.at));
}

type AngleMode = GuidedAngle | 'direct';
type Choice = { label: string; source: PlaneSource };
type FaceChoice = { label: string; face: FaceRef };

export class PlaneGuide {
  private readonly choices: Record<Mode, Choice[]> = {
    faceAngle: [],
    foot: [],
    lineFace: [],
  };
  private readonly faces: FaceChoice[] = [];
  private readonly solid;
  private readonly form;
  private readonly points: NamedPoint[] = [];
  private readonly picks: number[] = [];
  private readonly links: [number, number][] = [];
  readonly snapshot: string;
  readonly angleModes: readonly GuidedAngle[];
  private mode: AngleMode | 'foot';
  private first = -1;
  private second = -1;
  private readonly id = crypto.randomUUID();

  constructor(
    p: Projection,
    figure: Figure,
    marks: PlacedMark[],
    snapshot: string,
    tool: 'angle' | 'foot'
  ) {
    const { solid } = p;
    this.solid = solid;
    this.form = p.form;
    this.snapshot = snapshot;
    this.mode = tool === 'angle' ? 'direct' : 'foot';
    this.angleModes = [];
    const names = new Map<number, string>();
    const byVertex = new Map<number, number>();
    const points = this.points;
    const point = (ref: PointRef, label: string) => {
      const at = pointOf(solid, ref);
      if (!at) return;
      points.push({ at, label, ref });
      if (tool === 'foot')
        this.choices.foot.push({ label, source: { at: ref, type: 'foot' } });
    };
    for (const { ref, letter, vertex } of solid.corners) {
      const label =
        figure.names.find(
          ({ corner }) =>
            corner?.part === ref.part && corner.corner === ref.corner
        )?.text || letter;
      names.set(vertex, label);
      byVertex.set(vertex, points.length);
      point(ref, label);
    }
    for (const mark of marks)
      if (mark.type === 'point')
        point(
          mark.at,
          mark.text || m.graph_construct_point({ number: points.length + 1 })
        );
    for (const flat of solid.flats) {
      if (flat.radius !== null || solid.faces[flat.face].internal) continue;
      const label = flat.corners.map((v) => names.get(v)).join('');
      const face = faceRef(p, flat);
      this.faces.push({ face, label });
      if (tool === 'angle')
        this.choices.faceAngle.push({
          label,
          source: { face, type: 'faceAngle' },
        });
    }
    if (tool === 'foot') return;
    for (const {
      edge: [a, b],
      part,
    } of solid.markable.values()) {
      const { corners } = solid.parts[part];
      const start = byVertex.get(corners[a]),
        end = byVertex.get(corners[b]);
      if (start !== undefined && end !== undefined)
        this.links.push([start, end]);
      this.choices.lineFace.push({
        label: [names.get(corners[a]), names.get(corners[b])].join(''),
        source: {
          line: [
            { corner: a, part },
            { corner: b, part },
          ],
          type: 'lineFace',
        },
      });
    }
    let index = 0;
    for (const mark of marks) {
      if (mark.type !== 'segment') continue;
      const [a, b] = [mark.from, mark.to].map((ref) => pointOf(solid, ref));
      if (!a || !b) continue;
      const [start, end] = [a, b].map((v) =>
        points.findIndex((point) => samePlace(point.at, v))
      );
      if (start >= 0 && end >= 0 && start !== end)
        this.links.push([start, end]);
      const label = [points[start]?.label, points[end]?.label];
      const segment = m.drawing_board_planes_segment({ number: ++index });
      this.choices.lineFace.push({
        label: label.every(Boolean)
          ? segment + ' · ' + label.join('')
          : segment,
        source: { line: [mark.from, mark.to], type: 'lineFace' },
      });
    }
    // A box, for instance, only offers line-to-plane once there is a
    // diagonal. Check once per snapshot, not on every pointer move.
    const available: GuidedAngle[] = (
      ['lineFace', 'faceAngle'] as const
    ).filter((mode) =>
      this.choices[mode].some(({ source }) =>
        this.faces.some(({ face }) => planeMark(solid, source, face, this.id))
      )
    );
    if (spansSpace(this.points)) available.push('planeAngle');
    this.angleModes = available;
  }

  get direct() {
    return this.mode === 'direct';
  }

  chooseAngle(mode: AngleMode) {
    if (
      this.mode === 'foot' ||
      (mode !== 'direct' && !this.angleModes.includes(mode))
    )
      return;
    this.mode = mode;
    this.picks.length = 0;
    this.first = -1;
    this.second = -1;
  }

  private get source(): PlaneSource | undefined {
    return this.mode === 'direct' || this.mode === 'planeAngle'
      ? undefined
      : this.choices[this.mode][this.first]?.source;
  }
  private get face(): FaceRef | undefined {
    return this.faces[this.second]?.face;
  }
  private nextPoint(step: number, index: number) {
    const point = this.points[index];
    if (!point) return false;
    const [a, b, c] = this.picks.map((i) => this.points[i]);
    if (step === 0) return true;
    if (step === 1) return !samePlace(a.at, point.at);
    if (step === 2) return !!perpendicularToLine(a.at, b.at, point.at);
    return !!planeBend(a.at, b.at, c.at, point.at);
  }
  private get planeReading() {
    if (this.picks.length !== 4) return null;
    const [a, b, c, d] = this.picks.map((i) => this.points[i]);
    const bend = planeBend(a.at, b.at, c.at, d.at);
    if (!bend) return null;
    const mark: PlacedMark = {
      at: [a.ref, b.ref, c.ref, d.ref],
      id: this.id,
      text: 'θ',
      type: 'planeAngle',
    };
    if (storedMark(this.form, mark).on.length > MARK_PARTS_MAX) return null;
    return { mark, value: degreesAt(bend.middle, ...bend.arms) };
  }
  get preview() {
    if (this.mode === 'planeAngle') return this.planeReading;
    return this.source && this.face
      ? planeMark(this.solid, this.source, this.face, this.id)
      : null;
  }

  private valid(index: number) {
    return (
      !!this.source &&
      !!planeMark(this.solid, this.source, this.faces[index].face, this.id)
    );
  }

  /** Resolve screen choices anew after a turn. A second pick only accepts
   * faces on which the requested construction can actually be drawn. */
  hit(p: Projection, at: Vec) {
    if (this.mode === 'direct') return -1;
    if (this.mode === 'planeAngle') {
      let best = 16,
        hit = -1;
      for (const [i, point] of this.points.entries()) {
        const [x, y] = p.onScreen(point.at);
        const off = Math.hypot(x - at[0], y - at[1]);
        if (off < best && this.nextPoint(Math.min(this.picks.length, 3), i)) {
          best = off;
          hit = i;
        }
      }
      if (hit >= 0 || this.picks.length) return hit;
      // An existing edge or segment can supply both ends in a single tap.
      let line: [number, number] | undefined;
      let near = NEAR;
      for (const pair of this.links) {
        const [a, b] = pair;
        const { off } = offLine(at, [
          p.onScreen(this.points[a].at),
          p.onScreen(this.points[b].at),
        ]);
        if (off < near) {
          line = pair;
          near = off;
        }
      }
      return line ?? -1;
    }
    if (this.source || this.mode === 'faceAngle') {
      const faceIndex = (flat: Parameters<typeof faceRef>[1]) =>
        this.faces.findIndex((o) => flatOf(p.solid, o.face) === flat);
      const hit = faceAt(p, at, (flat) => {
        const index = faceIndex(flat);
        return index >= 0 && (!this.source || this.valid(index));
      });
      return hit ? faceIndex(hit) : -1;
    }
    let index = -1;
    let best = this.mode === 'foot' ? 16 : NEAR;
    for (const [i, { source }] of this.choices[this.mode].entries()) {
      const [a, b] = this.screen(p, source);
      if (!a) continue;
      const distance = b
        ? offLine(at, [a, b]).off
        : Math.hypot(a[0] - at[0], a[1] - at[1]);
      if (distance < best) {
        index = i;
        best = distance;
      }
    }
    return index;
  }

  private screen(p: Projection, source: PlaneSource) {
    const refs =
      source.type === 'foot'
        ? [source.at]
        : source.type === 'lineFace'
          ? source.line
          : [];
    return refs.flatMap((ref) => {
      const point = pointOf(this.solid, ref);
      return point ? [p.onScreen(point)] : [];
    });
  }

  pick(index: number | [number, number]) {
    if (Array.isArray(index)) {
      if (this.mode === 'planeAngle' && !this.picks.length)
        this.picks.push(...index);
      return;
    }
    if (index < 0 || this.direct) return;
    if (this.mode === 'planeAngle') {
      const step = Math.min(this.picks.length, 3);
      if (this.nextPoint(step, index)) this.picks[step] = index;
      return;
    }
    if (this.source) this.second = index;
    else this.first = index;
  }

  highlight(
    p: Projection,
    pointer: Vec | null,
    fill: (p: Projection, f: FaceRef) => void,
    stroke: (line: Vec[]) => void,
    dot: (v: Vec) => void
  ) {
    if (this.mode === 'direct') return;
    const hover = pointer ? this.hit(p, pointer) : -1;
    if (Array.isArray(hover)) {
      stroke(hover.map((i) => p.onScreen(this.points[i].at)));
      return;
    }
    if (this.mode === 'planeAngle') {
      const picked = this.picks.map((i) => p.onScreen(this.points[i].at));
      if (picked.length >= 2) stroke(picked.slice(0, 2));
      for (const point of picked) dot(point);
      if (hover >= 0) dot(p.onScreen(this.points[hover].at));
      return;
    }
    const source = this.source ?? this.choices[this.mode][hover]?.source;
    if (!source) return;
    if (source.type === 'faceAngle') fill(p, source.face);
    else {
      const [a, b] = this.screen(p, source);
      if (a && b) stroke([a, b]);
      else if (a) dot(a);
    }
    const target = this.face ?? (this.source && this.faces[hover]?.face);
    if (target) fill(p, target);
  }

  panel(
    refresh: () => void,
    cancel: () => void,
    apply: (mark: PlacedMark) => void,
    modeChanged: () => void,
    angleEditor?: TemplateResult
  ) {
    const mode = this.mode;
    const heading =
      mode === 'foot'
        ? html`<strong>${m.drawing_board_build_perpendicular()}</strong>`
        : this.angleModes.length
          ? html`<label><span>${m.drawing_board_angle_mode()}</span>
      <select .value=${live(mode)} @change=${(e: Event) => {
        this.chooseAngle((e.target as HTMLSelectElement).value as AngleMode);
        modeChanged();
        refresh();
      }}>
      <option value="direct" ?selected=${mode === 'direct'}>${m.drawing_board_angle_direct()}</option>
      ${this.angleModes.map((key) => html`<option value=${key} ?selected=${key === mode}>${key === 'planeAngle' ? m.drawing_board_planes_points() : modes[key][0]()}</option>`)}
      </select></label>`
          : nothing;
    if (mode === 'direct')
      return html`<div class="capy-solid-panel capy-reshape capy-build">
      ${heading}
      ${angleEditor ?? html`<div class="capy-reshape-hint">${m.drawing_board_angle_pick_help()}</div>`}
    </div>`;
    const help =
      mode === 'planeAngle'
        ? m.drawing_board_planes_points_help
        : modes[mode][2];
    const preview = this.preview;
    const available = this.faces.map((_, i) => this.valid(i));
    const blocked =
      mode === 'planeAngle'
        ? this.picks.length === 4 && !preview
        : !!this.source && !available.some(Boolean);
    const select = (
      title: string,
      options: { label: string }[],
      selected: number,
      step: number
    ) => html`
      <label><span>${title}</span><select .value=${live(String(selected))} ?disabled=${mode === 'planeAngle' ? step > this.picks.length : step === 1 && !this.source} @change=${(
        e: Event
      ) => {
        const index = Number((e.target as HTMLSelectElement).value);
        if (mode === 'planeAngle') {
          this.picks.length = step;
          if (index >= 0) this.pick(index);
        } else if (step === 1) this.second = index;
        else {
          this.first = index;
          this.second = -1;
        }
        refresh();
      }}>
      <option value="-1" ?selected=${selected < 0}>${m.drawing_board_solid_surface_pick()}</option>
      ${options.map(({ label }, i) => html`<option value=${i} ?selected=${i === selected} ?disabled=${mode === 'planeAngle' ? step <= this.picks.length && !this.nextPoint(step, i) : step === 1 && !available[i]}>${label}</option>`)}
      </select></label>`;
    return html`<div class="capy-solid-panel capy-reshape capy-build" data-slice>
      ${heading}
      ${
        mode === 'planeAngle'
          ? html`<div class="capy-plane-points">${prompts.map((prompt, step) => select(prompt(), this.points, this.picks[step] ?? -1, step))}</div>`
          : html`
      ${select(modes[mode][1](), this.choices[mode], this.first, 0)}
      ${select(mode === 'faceAngle' ? m.drawing_board_planes_second() : m.drawing_board_solid_base_face(), this.faces, this.second, 1)}`
      }
      <div class="capy-reshape-hint" role="status" ?data-blocked=${blocked}>${blocked && mode === 'planeAngle' ? m.drawing_board_planes_owners() : html`${help()} ${blocked ? m.drawing_board_planes_invalid() : nothing}`}</div>
      ${preview || mode === 'planeAngle' ? html`<div class="capy-reshape-head"><strong>${this.mode === 'foot' ? m.drawing_board_planes_distance() : m.drawing_board_planes_reading()}</strong><output>${preview ? (this.mode === 'foot' ? lengthText(preview.value) : degreesText(preview.value)) : '—'}</output></div>` : nothing}
      <div class="capy-build-actions">
      <button type="button" @click=${cancel}>${m.action_cancel()}</button>
      <button type="button" data-primary ?disabled=${!preview} @click=${() => {
        if (preview) apply(preview.mark);
      }}>${m.action_apply()}</button>
      </div>
    </div>`;
  }
}
