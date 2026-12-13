import { zodResolver } from '@hookform/resolvers/zod';
import { createRoot } from 'react-dom/client';
import { useForm } from 'react-hook-form';
import { z } from 'zod';
import { BOARD_CATALOG } from '@/api/board.generated';
import { Button } from '@/components/ui/Button';
import { InputError } from '@/components/ui/Input';
import { Textarea } from '@/components/ui/TextArea';
import { LETTERS, type Vec3 } from '@/features/solid/mesh';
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
          message: m.drawing_board_solid_surface_vertex_error(),
          path: ['vertices'],
        });
        return z.NEVER;
      }
      points.push([Number(xyz[0]), Number(xyz[1]), Number(xyz[2])]);
    }
    const loops = rows(faces).map((row) =>
      Array.from(row.replace(spaces, ''), (letter) => LETTERS.indexOf(letter))
    );
    if (!validSurface(points, loops)) {
      ctx.addIssue({
        code: 'custom',
        message: m.drawing_board_solid_surface_face_error(),
        path: ['faces'],
      });
      return z.NEVER;
    }
    return { faces: loops, kind: 'surface', vertices: points };
  });

type Props = {
  part: Surface;
  save: (part: Surface) => boolean;
  close: () => void;
};
function SurfaceFields({ part, save, close }: Props) {
  const {
    register,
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
  return (
    <form
      className="flex flex-col gap-3"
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
      <p className="text-sm">{m.drawing_board_solid_surface_hint()}</p>
      <label className="flex flex-col gap-1">
        {m.drawing_board_solid_surface_vertices()}
        <Textarea
          className="max-h-44 font-mono text-sm"
          maxLength={limit}
          spellCheck={false}
          {...register('vertices')}
        />
      </label>
      {errors.vertices && <InputError>{errors.vertices.message}</InputError>}
      <label className="flex flex-col gap-1">
        {m.drawing_board_solid_surface_faces()}
        <Textarea
          className="font-mono text-sm"
          maxLength={limit}
          spellCheck={false}
          {...register('faces')}
        />
      </label>
      {errors.faces && <InputError>{errors.faces.message}</InputError>}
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
