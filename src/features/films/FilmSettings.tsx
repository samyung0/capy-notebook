import { useEffect, useState } from 'react';
import type { FilmDisplay } from '@/api/types';
import { Switch } from '@/components/ui/Switch';
import { m } from '@/i18n';

export const originalDisplay: FilmDisplay = {
  hideControls: false,
  transparent: false,
};

interface Props {
  onChange: (display: FilmDisplay) => void;
  value?: FilmDisplay;
}

export function FilmSettings({
  drawn,
  inline = false,
  value = originalDisplay,
  onChange,
}: Props & { drawn: boolean; inline?: boolean }) {
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <div className="flex flex-wrap gap-x-6 text-sm">
        {drawn && (
          <label className="flex min-h-9 cursor-pointer items-center gap-2">
            <Switch
              checked={value.transparent}
              onCheckedChange={(transparent) =>
                onChange({ ...value, transparent })
              }
              size="sm"
            />
            {m.film_transparent()}
          </label>
        )}
        <label className="flex min-h-9 cursor-pointer items-center gap-2">
          <Switch
            checked={value.hideControls}
            onCheckedChange={(hideControls) =>
              onChange({ ...value, hideControls })
            }
            size="sm"
          />
          {m.film_hide_controls()}
        </label>
      </div>
      {!inline && (
        <p className="t-meta text-fg-muted">
          {drawn ? m.film_embed_hint() : m.film_video_embed_hint()}
        </p>
      )}
    </div>
  );
}

// Only peek at the bounded CMV header. The server checks the entire upload.
async function readForm(file: File) {
  const bytes = await file.slice(0, 8 + 65_536).arrayBuffer();
  if (
    bytes.byteLength < 8 ||
    new DataView(bytes).getUint32(0) !== 0x43_4d_56_30
  )
    return;
  const length = new DataView(bytes).getUint32(4, true);
  if (length + 8 > bytes.byteLength) return;
  const header: unknown = JSON.parse(
    new TextDecoder().decode(new Uint8Array(bytes, 8, length))
  );
  if (
    header &&
    typeof header === 'object' &&
    'form' in header &&
    (header.form === 'drawn' || header.form === 'video')
  )
    return header.form;
}

export function UploadFilmSettings({ file, ...props }: Props & { file: File }) {
  const [form, setForm] = useState<'drawn' | 'video'>();
  useEffect(() => {
    let active = true;
    void readForm(file).then(
      (result) => {
        if (active) setForm(result);
      },
      () => {
        /* Invalid films are reported by upload. */
      }
    );
    return () => {
      active = false;
    };
  }, [file]);
  if (!form) return null;
  return (
    <div className="pt-2 pb-3 pl-6">
      <div className="font-semibold text-sm">{m.film_embed_settings()}</div>
      <FilmSettings drawn={form === 'drawn'} {...props} />
    </div>
  );
}
