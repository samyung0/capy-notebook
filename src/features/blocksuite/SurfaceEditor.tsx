import { zodResolver } from '@hookform/resolvers/zod';
import { type SyntheticEvent, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { useForm } from 'react-hook-form';
import { z } from 'zod';
import { BOARD_CATALOG } from '@/api/board.generated';
import { Button } from '@/components/ui/Button';
import { InputError } from '@/components/ui/Input';
import { Textarea } from '@/components/ui/TextArea';
import { DEFAULT_TURN, figureOf, project } from '@/features/solid/figure';
import { LETTERS, samePlace, type Vec3 } from '@/features/solid/mesh';
import { type Surface, validSurface } from '@/features/solid/surface';
import { m } from '@/i18n';

const { SOLID_VERTICES_MAX, SOLID_SIZE_MAX } = BOARD_CATALOG.limits;
const lines = /\r?\n/;
const separators = /[\s,]+/;
const spaces = /\s+/g;
const decimal = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;
const rows = (s: string) =>
  s
    .trim()
    .split(lines)
    .map((row) => row.trim().toUpperCase());
const limit = 2048;

export const surfaceSchema = z
  .object({ faces: z.string().max(limit), vertices: z.string().max(limit) })
  .transform(({ vertices, faces }, ctx): Surface => {
    const points: Vec3[] = [];
    for (const row of rows(vertices)) {
      const [name, ...xyz] = row.split(separators);
      if (
        points.length >= SOLID_VERTICES_MAX ||
        name !== LETTERS[points.length] ||
        xyz.length !== 3 ||
        xyz.some(
          (v) => !decimal.test(v) || Math.abs(Number(v)) > SOLID_SIZE_MAX
        )
      ) {
        ctx.addIssue({
          code: 'custom',
          message:
            points.length >= SOLID_VERTICES_MAX
              ? m.drawing_board_solid_surface_vertex_limit()
              : m.drawing_board_solid_surface_vertex_error({
                  letter: LETTERS[points.length],
                  line: points.length + 1,
                }),
          path: ['vertices'],
        });
        return z.NEVER;
      }
      points.push([Number(xyz[0]), Number(xyz[1]), Number(xyz[2])]);
    }
    if (
      points.length < 3 ||
      points.some((p, i) => points.slice(0, i).some((q) => samePlace(p, q)))
    ) {
      ctx.addIssue({
        code: 'custom',
        message: m.drawing_board_solid_surface_vertex_limit(),
        path: ['vertices'],
      });
      return z.NEVER;
    }
    const loops = rows(faces).map((row) =>
      Array.from(row.replace(spaces, ''), (letter) => LETTERS.indexOf(letter))
    );
    if (!validSurface(points, loops)) {
      const bad = loops.findIndex(
        (face) =>
          face.length < 3 ||
          face.length > BOARD_CATALOG.limits.SOLID_FACE_CORNERS_MAX ||
          new Set(face).size !== face.length ||
          face.some((i) => i < 0 || i >= points.length)
      );
      ctx.addIssue({
        code: 'custom',
        message:
          bad === -1
            ? m.drawing_board_solid_surface_face_error()
            : m.drawing_board_solid_surface_face_row({ line: bad + 1 }),
        path: ['faces'],
      });
      return z.NEVER;
    }
    return { faces: loops, kind: 'surface', vertices: points };
  });

type Row = { field: string; index: number };
function explainPoint([x, y, z]: Vec3) {
  return m.drawing_board_solid_surface_example({
    x:
      x < 0
        ? m.drawing_board_solid_surface_left({ n: -x })
        : m.drawing_board_solid_surface_right({ n: x }),
    y:
      y < 0
        ? m.drawing_board_solid_surface_down({ n: -y })
        : m.drawing_board_solid_surface_up({ n: y }),
    z:
      z < 0
        ? m.drawing_board_solid_surface_away({ n: -z })
        : m.drawing_board_solid_surface_towards({ n: z }),
  });
}
function SurfacePreview({ part, row }: { part: Surface; row: Row }) {
  const view = project(
    [{ ...part, id: 'preview' }],
    DEFAULT_TURN,
    { h: 156, w: 180, x: 0, y: 0 },
    'box',
    25
  );
  const { edges, hidden, names } = figureOf(view, 'dashed', []);
  const path = (runs: typeof edges) =>
    runs.map((run) => 'M' + run.join(' ')).join('');
  const point = row.field === 'vertices' ? view.points[row.index] : undefined;
  const face = row.field === 'faces' ? part.faces[row.index] : undefined;
  return (
    <svg
      aria-label={m.drawing_board_solid_surface_preview()}
      className="w-full"
      role="img"
      viewBox="0 0 180 156"
    >
      <title>{m.drawing_board_solid_surface_preview()}</title>
      <g
        fill="none"
        stroke="currentColor"
        strokeLinejoin="round"
        strokeWidth="1.6"
      >
        <path d={path(hidden)} strokeDasharray="4 4" />
        <path d={path(edges)} />
      </g>
      {face && (
        <polygon
          className="text-action-accent"
          fill="currentColor"
          fillOpacity="0.2"
          points={face.map((i) => view.points[i]).join(' ')}
          stroke="currentColor"
          strokeWidth="2.5"
        />
      )}
      {point && (
        <circle
          className="text-action-accent"
          cx={point[0]}
          cy={point[1]}
          fill="currentColor"
          r="5"
        />
      )}
      {names.map(({ at: [x, y], text }) => (
        <text
          dominantBaseline="central"
          fill="currentColor"
          fontSize="14"
          key={text}
          textAnchor="middle"
          x={x}
          y={y}
        >
          {text}
        </text>
      ))}
    </svg>
  );
}

type Props = {
  part: Surface;
  save: (part: Surface) => boolean;
  close: () => void;
};
function SurfaceFields({ part, save, close }: Props) {
  const {
    register,
    watch,
    handleSubmit,
    setError,
    formState: { errors },
  } = useForm({
    defaultValues: {
      faces: part.faces
        .map((face) => face.map((i) => LETTERS[i]).join(''))
        .join('\n'),
      vertices: part.vertices
        .map((p, i) => [LETTERS[i], ...p].join(' '))
        .join('\n'),
    },
    resolver: zodResolver(surfaceSchema),
  });
  const [row, setRow] = useState<Row>({ field: 'vertices', index: 0 });
  const select = ({
    currentTarget: input,
  }: SyntheticEvent<HTMLTextAreaElement>) => {
    const index =
      input.value.slice(0, input.selectionStart).trimStart().split(lines)
        .length - 1;
    setRow({ field: input.name, index });
  };
  const preview = surfaceSchema.safeParse(watch());
  const vertex =
    row.field === 'vertices' ? preview.data?.vertices[row.index] : undefined;
  const face =
    row.field === 'faces' ? preview.data?.faces[row.index] : undefined;
  return (
    <form
      className="flex flex-col gap-2"
      onSubmit={handleSubmit((next) => {
        if (save(next)) close();
        else
          setError('root', {
            message: m.drawing_board_solid_surface_changed(),
          });
      })}
    >
      <h2 className="font-semibold text-base">
        {m.drawing_board_solid_surface_edit()}
      </h2>
      <div className="grid min-h-40 grid-cols-2 items-center gap-2 rounded-card border border-line bg-field p-2">
        {preview.success ? (
          <SurfacePreview part={preview.data} row={row} />
        ) : (
          <p className="text-fg-muted text-sm">
            {m.drawing_board_solid_surface_preview_wait()}
          </p>
        )}
        <div className="flex flex-col gap-2 text-sm">
          <p>{m.drawing_board_solid_surface_axes()}</p>
          {vertex && (
            <div className="wrap-anywhere">
              <code className="font-semibold">
                {[LETTERS[row.index], ...vertex].join(' ')}
              </code>
              <p className="text-fg-muted">{explainPoint(vertex)}</p>
            </div>
          )}
          {face && (
            <p className="font-medium">
              {[...face, face[0]].map((i) => LETTERS[i]).join(' → ')}
            </p>
          )}
        </div>
      </div>
      <label className="flex flex-col gap-1">
        <span className="font-semibold">
          {m.drawing_board_solid_surface_vertices()} · X Y Z
        </span>
        <span className="text-fg-muted text-sm">
          {m.drawing_board_solid_surface_vertex_help()}
        </span>
        <Textarea
          className="max-h-36 font-mono text-sm"
          maxLength={limit}
          onClick={select}
          onFocus={select}
          onInput={select}
          onSelect={select}
          spellCheck={false}
          {...register('vertices')}
        />
      </label>
      {errors.vertices && <InputError>{errors.vertices.message}</InputError>}
      <label className="flex flex-col gap-1">
        <span className="font-semibold">
          {m.drawing_board_solid_surface_faces()}
        </span>
        <span className="text-fg-muted text-sm">
          {m.drawing_board_solid_surface_face_help()}
        </span>
        <Textarea
          className="font-mono text-sm"
          maxLength={limit}
          onClick={select}
          onFocus={select}
          onInput={select}
          onSelect={select}
          spellCheck={false}
          {...register('faces')}
        />
      </label>
      {errors.faces && <InputError>{errors.faces.message}</InputError>}
      <p className="text-fg-muted text-sm">
        {m.drawing_board_solid_surface_hint()}
      </p>
      {errors.root && <InputError>{errors.root.message}</InputError>}
      <div className="flex justify-end gap-2">
        <Button onClick={close} type="button" variant="outline">
          {m.action_cancel()}
        </Button>
        <Button type="submit">{m.action_apply()}</Button>
      </div>
    </form>
  );
}

// The board editor is a Lit host. Keep the draft out of its redraw cycle.
export function editSurface(
  host: HTMLElement,
  part: Surface,
  save: Props['save'],
  done: () => void
) {
  const dialog = document.createElement('dialog');
  dialog.className = 'capy-surface-dialog';
  dialog.setAttribute('aria-label', m.drawing_board_solid_surface_edit());
  host.append(dialog);
  const root = createRoot(dialog);
  const close = () => {
    dialog.close();
    dialog.remove();
    root.unmount();
    done();
  };
  dialog.addEventListener('cancel', close);
  root.render(<SurfaceFields close={close} part={part} save={save} />);
  dialog.showModal();
  return close;
}
