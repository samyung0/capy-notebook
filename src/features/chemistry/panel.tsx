import { zodResolver } from '@hookform/resolvers/zod';
import { useEffect, useRef, useState } from 'react';
import { useForm } from 'react-hook-form';
import { z } from 'zod';
import { Button } from '@/components/ui/Button';
import {
  DialogFooter,
  DialogPrimary,
  SimpleDialog,
} from '@/components/ui/Dialog';
import { Textarea } from '@/components/ui/TextArea';
import { EditorHoldScope } from '@/features/collaboration/CollaborationHold';
import { m } from '@/i18n';
import { useChemistryDialog } from './host';
import { equation, picture, showModel, structure } from './render';
import { bounded, FORMATS, SOURCE_LIMIT, smilesParts } from './source';

const PDB_FILE = /\.pdb$/i;
const DEPTH = /3D\b/;
const SMILES_FILE = /\.(smi|smiles)$/i;

export interface ChemicalImage {
  file: File;
  model3d?: string;
}
type Request =
  | { kind: 'equation' }
  | { kind: 'image'; live: boolean }
  | { kind: 'view'; model: string; still: string };
type Output = ChemicalImage | string | undefined;
type Preview =
  | { img: HTMLImageElement }
  | { tex: string }
  | Awaited<ReturnType<typeof showModel>>;
const schema = z.object({ source: z.string().min(1).max(SOURCE_LIMIT) });
function Panel({
  request,
  close,
}: {
  request: Request;
  close: (answer?: Output) => void;
}) {
  const view = request.kind === 'view';
  const math = request.kind === 'equation';
  const [three, setThree] = useState(view);
  const [busy, setBusy] = useState(false);
  const [detail, setDetail] = useState(false);
  const [paste, setPaste] = useState(false);
  const [fileSource, setFileSource] = useState('');
  const [error, setError] = useState('');
  const host = useRef<HTMLDivElement>(null);
  const [result, setResult] = useState<Preview>();
  const current = useRef<AbortController | null>(null);
  const { register, getValues } = useForm<z.infer<typeof schema>>({
    resolver: zodResolver(schema),
  });
  function clear() {
    current.current?.abort();
    host.current?.replaceChildren();
    setResult(undefined);
    setError('');
    setBusy(false);
  }
  async function preview() {
    clear();
    setBusy(true);
    const controller = new AbortController();
    current.current = controller;
    const { signal } = controller;
    const container = host.current;
    if (!container) return;
    try {
      let pose: number[] | undefined;
      let text: string;
      if (request.kind === 'view') {
        if (request.model.length > SOURCE_LIMIT * 2)
          throw new Error('Model too large');
        const parsed = z
          .object({ data: z.string(), pose: z.array(z.number()).length(8) })
          .parse(JSON.parse(request.model));
        text = parsed.data;
        pose = parsed.pose;
      } else if (math || paste) {
        text = bounded(schema.parse(getValues()).source);
        if (paste) smilesParts(text.trim());
      } else text = bounded(fileSource);
      let ready: Preview;
      if (math) ready = { tex: await equation(text, container) };
      else if (three) ready = await showModel(container, text, signal, pose);
      else {
        const img = await structure(text, signal);
        if (signal.aborted) return;
        container.replaceChildren(img);
        ready = { img };
      }
      if (signal.aborted) return;
      setResult(ready);
      if ('canvas' in ready)
        ready.canvas.addEventListener(
          'webglcontextlost',
          () => {
            clear();
            setError(m.chem_unavailable());
          },
          { signal }
        );
    } catch {
      if (!signal.aborted)
        setError(
          view
            ? m.chem_unavailable()
            : math
              ? m.chem_invalid_equation()
              : m.chem_bad()
        );
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  }
  useEffect(() => {
    if (view) void preview();
    return () => current.current?.abort();
  }, [view]);
  async function save() {
    if (!result || busy) return;
    if ('tex' in result) {
      close(result.tex);
      return;
    }
    setBusy(true);
    try {
      const live =
        'canvas' in result && request.kind === 'image' && request.live;
      const model3d = live
        ? JSON.stringify({ data: result.data, pose: result.pose() })
        : undefined;
      const file = await picture(
        'img' in result ? result.img : result.capture(detail ? 1440 : 960),
        detail
      );
      if (!current.current?.signal.aborted) close({ file, model3d });
    } catch {
      setBusy(false);
      setError(m.chem_timeout());
    }
  }
  return (
    <div className="space-y-3" data-chemical="">
      {!view && (
        <>
          {!math && (
            <div className="flex flex-wrap gap-2">
              {[false, true].map((active) => (
                <Button
                  aria-pressed={three === active}
                  disabled={busy}
                  key={String(active)}
                  onClick={() => {
                    if (active !== three) {
                      clear();
                      setThree(active);
                      setPaste(false);
                    }
                  }}
                  size="sm"
                  type="button"
                  variant={three === active ? 'dark' : 'outline'}
                >
                  {active ? m.chem_3d() : m.chem_2d()}
                </Button>
              ))}
            </div>
          )}
          {!math && (
            <div className="flex flex-wrap items-center gap-2">
              {!paste && (
                <input
                  accept={FORMATS}
                  aria-label={m.chem_source()}
                  className="min-w-0 flex-1 basis-52 text-sm file:mr-2 file:rounded-button file:border file:border-line file:px-3 file:py-2"
                  disabled={busy}
                  onChange={async (e) => {
                    const file = e.target.files?.[0];
                    clear();
                    setFileSource('');
                    if (!file) return;
                    setBusy(true);
                    try {
                      if (file.size > SOURCE_LIMIT)
                        throw new Error('File too large');
                      const source = bounded(await file.text());
                      setFileSource(source);
                      if (
                        PDB_FILE.test(file.name) ||
                        DEPTH.test(source.split('\n')[1] ?? '')
                      )
                        setThree(true);
                      else if (SMILES_FILE.test(file.name)) setThree(false);
                    } catch {
                      setError(m.chem_bad());
                    } finally {
                      setBusy(false);
                    }
                  }}
                  type="file"
                />
              )}
              {!three && (
                <Button
                  disabled={busy}
                  onClick={() => {
                    clear();
                    setFileSource('');
                    setPaste(!paste);
                  }}
                  size="sm"
                  type="button"
                  variant="outline"
                >
                  {paste ? m.chem_file() : m.chem_paste()}
                </Button>
              )}
            </div>
          )}
          {(math || paste) && (
            <label className="block space-y-1 text-sm">
              <span>{math ? m.chem_notation() : 'SMILES'}</span>
              <Textarea
                {...register('source', { onChange: clear })}
                className="font-mono text-sm"
                disabled={busy}
                maxLength={math ? 320 : SOURCE_LIMIT}
                placeholder={
                  math ? '2H2(g) + O2(g) -> 2H2O(l)' : 'CC(=O)Oc1ccccc1C(=O)O'
                }
                spellCheck={false}
              />
            </label>
          )}
          <p className="text-fg-muted text-sm">
            {math ? m.chem_equation_help() : m.chem_help()}
          </p>
        </>
      )}
      <div className="relative overflow-hidden rounded-card border border-line bg-white text-black">
        <div
          className={
            math
              ? 'min-h-20 overflow-auto p-2 text-lg'
              : three
                ? 'relative aspect-square w-full touch-none sm:aspect-2/1'
                : 'relative aspect-2/1 w-full touch-none'
          }
          ref={host}
        />
        {request.kind === 'view' && !result && (
          <img
            alt={m.chem_structure()}
            className="absolute inset-0 size-full object-contain"
            src={request.still}
          />
        )}
        {!view && !result && (
          <span className="pointer-events-none absolute inset-0 grid place-items-center px-2 text-center text-slate-600 text-sm">
            {busy ? '…' : m.chem_ready()}
          </span>
        )}
      </div>
      {error && (
        <p className="text-sm text-solid-error" role="alert">
          {error}
        </p>
      )}
      {three && !error && (
        <p className="text-sm">
          {m.chem_rotate()}{' '}
          {request.kind === 'image' &&
            (request.live ? m.chem_share() : m.chem_still())}
        </p>
      )}
      {!view && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          {!math && (
            <label className="flex items-center gap-2 text-sm">
              <input
                checked={detail}
                onChange={(e) => setDetail(e.target.checked)}
                type="checkbox"
              />
              {m.chem_detail()}
            </label>
          )}
          <DialogFooter className="ml-auto gap-2">
            <Button
              disabled={busy || (!math && !paste && !fileSource)}
              onClick={preview}
              type="button"
              variant="outline"
            >
              {m.chem_preview()}
            </Button>
            <DialogPrimary cancelSize="md">
              <Button disabled={busy || !result} onClick={save} type="button">
                {m.chem_place()}
              </Button>
            </DialogPrimary>
          </DialogFooter>
        </div>
      )}
    </div>
  );
}

// React editors and the Lit board share the same app-level dialog.
function openPanel(request: Request) {
  return new Promise<Output>((resolve) => {
    if (useChemistryDialog.getState().dialog) {
      resolve(undefined);
      return;
    }
    function close(value?: Output) {
      useChemistryDialog.setState({ dialog: null });
      resolve(value);
    }
    const title =
      request.kind === 'equation'
        ? m.chem_equation()
        : request.kind === 'view'
          ? m.chem_3d()
          : m.chem_title();
    useChemistryDialog.setState({
      dialog: (
        <EditorHoldScope>
          <SimpleDialog onClose={() => close()} open title={title} width={580}>
            <Panel close={close} request={request} />
          </SimpleDialog>
        </EditorHoldScope>
      ),
    });
  });
}
export async function importChemical(live: boolean) {
  const result = await openPanel({ kind: 'image', live });
  return typeof result === 'object' ? result : undefined;
}
export async function insertEquation() {
  const result = await openPanel({ kind: 'equation' });
  return typeof result === 'string' ? result : undefined;
}
export function openModel(model: string, still: string) {
  return openPanel({ kind: 'view', model, still });
}
