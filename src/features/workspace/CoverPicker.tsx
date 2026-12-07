import {
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
  useEffect,
  useRef,
  useState,
} from 'react';
import { fitCoverImage } from '@/api/covers';
import type { CoverConfig } from '@/api/types';
import { Button } from '@/components/ui/Button';
import { CoverArt, useCoverPaint } from '@/components/ui/CoverArt';
import {
  Dialog,
  DialogCancel,
  DialogContent,
  DialogFooter,
  DialogTitle,
  useIsPhone,
} from '@/components/ui/Dialog';
import { Spinner } from '@/components/ui/feedback';
import { Icon } from '@/components/ui/Icon';
import { Tabs } from '@/components/ui/Tabs';
import { userToast } from '@/components/ui/userToast';
import { useFileDrop } from '@/features/files/fileDrop';
import { m } from '@/i18n';
import { cn } from '@/lib/cn';
import {
  CARD_RATIO,
  COVER_COLORS,
  GEO_PATTERNS,
  HERO_PATTERNS,
  hexColor,
  PAPER_COLORS,
} from '@/lib/coverArt';
import { errorCopy } from '@/lib/errors';
import { IMAGE_ACCEPT } from '@/lib/fitImage';

type Style = Exclude<CoverConfig['style'], 'image'>;
type Variant = Pick<CoverConfig, 'kind' | 'pattern'>;

/** Each style's name, its own variants (with labels where they have one), and its colours. */
const STYLES: {
  style: Style;
  label: () => string;
  heading?: () => string;
  variants: (Variant & { label?: () => string })[];
}[] = [
  {
    heading: m.cover_subject,
    label: m.cover_style_symbols,
    style: 'symbols',
    variants: [
      { kind: 'math', label: m.cover_kind_math },
      { kind: 'latin', label: m.cover_kind_latin },
      { kind: 'kana', label: m.cover_kind_kana },
    ],
  },
  {
    heading: m.cover_subject,
    label: m.cover_style_doodles,
    style: 'doodles',
    variants: [
      { kind: 'math', label: m.cover_variant_science },
      { kind: 'latin', label: m.cover_kind_latin },
      { kind: 'kana', label: m.cover_kind_kana },
    ],
  },
  { label: m.cover_style_shelf, style: 'shelf', variants: [] },
  {
    heading: m.cover_paper,
    label: m.cover_style_paper,
    style: 'paper',
    variants: [
      { kind: 'math', label: m.cover_paper_grid },
      { kind: 'latin', label: m.cover_paper_ruled },
      { kind: 'kana', label: m.cover_paper_genko },
    ],
  },
  { label: m.cover_style_type, style: 'type', variants: [] },
  {
    heading: m.cover_pattern,
    label: m.cover_style_geo,
    style: 'geo',
    variants: GEO_PATTERNS.map((pattern) => ({ pattern })),
  },
  {
    heading: m.cover_pattern,
    label: m.cover_style_hero,
    style: 'hero',
    variants: HERO_PATTERNS.map((pattern) => ({ pattern })),
  },
];
const COLOR_NAMES = [
  m.cover_color_purple,
  m.cover_color_blue,
  m.cover_color_green,
  m.cover_color_red,
  m.cover_color_orange,
  m.cover_color_amber,
  m.cover_color_grey,
];
const PAPER_NAMES = [
  m.cover_paper_cream,
  m.cover_paper_white,
  m.cover_paper_grey,
  m.cover_paper_yellow,
];
/** Paper's colour is the paper itself, so it has paper tones only. */
const palette = (style: Style) =>
  style === 'paper'
    ? PAPER_COLORS.map((color, i) => ({ color, name: PAPER_NAMES[i] }))
    : COVER_COLORS.map((color, i) => ({ color, name: COLOR_NAMES[i] }));

/** A style with its variant; the colour carries over when the style allows it. */
function withStyle(
  style: Style,
  prev: CoverConfig | null,
  variant?: Variant
): CoverConfig {
  const colors = palette(style).map((item) => item.color);
  const color =
    prev && colors.includes(prev.color as never) ? prev.color : colors[0];
  const first = STYLES.find((item) => item.style === style)?.variants[0];
  const keep =
    prev?.style === style ? { kind: prev.kind, pattern: prev.pattern } : {};
  const pick = variant ?? (keep.kind || keep.pattern ? keep : first) ?? {};
  return {
    color,
    ...(pick.kind ? { kind: pick.kind } : {}),
    ...(pick.pattern ? { pattern: pick.pattern } : {}),
    ...(prev?.seed ? { seed: prev.seed } : {}),
    style,
  };
}

export const randomSeed = () => Math.random().toString(36).slice(2, 10);

/** A small strip of one cover option. */
function CoverTile({
  cover,
  name,
  ownerId,
  label,
  selected,
  onClick,
  tall,
}: {
  cover: CoverConfig;
  /** The item's name, which Big type draws. */
  name: string;
  ownerId: string;
  label: string;
  selected: boolean;
  onClick: () => void;
  tall?: boolean;
}) {
  const paint = useCoverPaint(ownerId, name, cover);
  return (
    <button
      aria-label={label}
      aria-pressed={selected}
      className={cn(
        'relative flex min-w-0 flex-col gap-1 rounded-card border-2 p-0.75 text-left outline-none transition-colors hover:bg-overlay-hover focus-visible:ring-2 focus-visible:ring-tint-accent-1-fg',
        selected
          ? 'border-solid-accent-1 bg-tint-accent-1 hover:bg-tint-accent-1'
          : 'border-transparent'
      )}
      onClick={onClick}
      type="button"
    >
      <span
        className={cn(
          'relative block w-full overflow-hidden rounded-button',
          tall ? 'h-14' : 'h-11'
        )}
      >
        <CoverArt paint={{ ...paint, shade: false }} />
      </span>
      {selected && (
        <span className="absolute top-2 right-2 rounded-full bg-tint-accent-1-fg p-0.5 text-surface">
          <Icon name="check" size={12} />
        </span>
      )}
    </button>
  );
}

/** An image on the Upload tab: a new one held here until Use cover uploads
 * it (`file`), or an uploaded or saved one (`asset`). `ratio` is its width
 * over its height once it has loaded. */
interface Photo {
  asset?: string;
  color: string;
  file?: File;
  ratio?: number;
  src: string;
  x: number;
  y: number;
}

/** The frame's tallest the image is drawn at (the mock's 400x300 frame). */
const FRAME_HEIGHT = 300;
/** An arrow key moves the crop by this share of its room. */
const KEY_STEP = 0.05;

const clamp = (value: number) => Math.min(1, Math.max(0, value));

/**
 * The whole image with a window of the card's shape over it, the rest
 * paled: dragging the image, or the handle's arrow keys (a slider), moves
 * the window along the axis the image has room on, which is the focal point
 * the card crops around (board PickReposition).
 */
function FocalFrame({
  photo,
  onMove,
}: {
  photo: Photo & { ratio: number };
  onMove: (x: number, y: number) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const drag = useRef<{
    clientX: number;
    clientY: number;
    x: number;
    y: number;
  } | null>(null);
  const wide = photo.ratio > CARD_RATIO;
  // The window's share of the image along the axis it moves on.
  const share = wide ? CARD_RATIO / photo.ratio : photo.ratio / CARD_RATIO;
  const movable = share < 0.995;
  const moveBy = (dx: number, dy: number, from = photo) => {
    const box = ref.current?.getBoundingClientRect();
    if (!box) return;
    const room = (wide ? box.width : box.height) * (1 - share);
    if (room <= 0) return;
    onMove(
      wide ? clamp(from.x + dx / room) : from.x,
      wide ? from.y : clamp(from.y + dy / room)
    );
  };
  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (!movable) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = {
      clientX: event.clientX,
      clientY: event.clientY,
      x: photo.x,
      y: photo.y,
    };
  };
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const start = drag.current;
    if (!start) return;
    moveBy(event.clientX - start.clientX, event.clientY - start.clientY, {
      ...photo,
      x: start.x,
      y: start.y,
    });
  };
  // The handle's value: the window's place along the axis it moves on.
  const value = wide ? photo.x : photo.y;
  const percent = Math.round(value * 100);
  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    const keys: Partial<Record<string, number>> = wide
      ? { ArrowLeft: -KEY_STEP, ArrowRight: KEY_STEP }
      : { ArrowDown: KEY_STEP, ArrowUp: -KEY_STEP };
    const step = keys[event.key];
    const next =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? 1
          : step === undefined
            ? undefined
            : clamp(value + step);
    if (next === undefined) return;
    event.preventDefault();
    onMove(wide ? next : photo.x, wide ? photo.y : next);
  };
  return (
    <div
      className={cn(
        'relative mx-auto touch-none select-none overflow-hidden rounded-card md:mx-0',
        movable && 'cursor-grab active:cursor-grabbing'
      )}
      onLostPointerCapture={() => {
        drag.current = null;
      }}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      ref={ref}
      style={{
        aspectRatio: photo.ratio,
        backgroundColor: photo.color,
        width: `min(100%, ${FRAME_HEIGHT * photo.ratio}px)`,
      }}
    >
      <img
        alt=""
        className="pointer-events-none size-full"
        draggable={false}
        src={photo.src}
      />
      {/* The window: its huge shadow pales everything outside it. */}
      <span
        className="pointer-events-none absolute rounded-[8px] shadow-[inset_0_0_0_2px_#fff,0_0_0_9999px_rgb(255_255_255/0.62)]"
        style={
          wide
            ? {
                bottom: 0,
                left: `${photo.x * (1 - share) * 100}%`,
                top: 0,
                width: `${share * 100}%`,
              }
            : {
                height: `${share * 100}%`,
                left: 0,
                right: 0,
                top: `${photo.y * (1 - share) * 100}%`,
              }
        }
      >
        {movable && (
          <button
            aria-label={m.cover_reposition()}
            aria-orientation={wide ? 'horizontal' : 'vertical'}
            aria-valuemax={100}
            aria-valuemin={0}
            aria-valuenow={percent}
            aria-valuetext={
              wide
                ? m.cover_crop_from_left({ percent })
                : m.cover_crop_from_top({ percent })
            }
            className="pointer-events-auto absolute top-1/2 left-1/2 grid size-10.5 -translate-x-1/2 -translate-y-1/2 cursor-grab place-items-center rounded-full bg-[rgb(20_20_20/0.62)] text-white outline-none focus-visible:ring-2 focus-visible:ring-white"
            onKeyDown={onKeyDown}
            role="slider"
            type="button"
          >
            <Icon name="move" />
          </button>
        )}
      </span>
    </div>
  );
}

/** The image's average colour, which the cover shows while it loads. */
function averageColor(image: HTMLImageElement) {
  const canvas = document.createElement('canvas');
  canvas.width = 1;
  canvas.height = 1;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('2d canvas is unavailable');
  context.drawImage(image, 0, 0, 1, 1);
  const [r, g, b] = context.getImageData(0, 0, 1, 1).data;
  return hexColor(r, g, b);
}

/**
 * Upload (board PickUpload, PickReposition): a dashed box that takes a
 * dropped image or Choose image, then the image in its focal frame with
 * Replace image and Remove image. A picked image is shrunk here (WebP, JPEG
 * on Safari) and uploads only at Use cover.
 */
function UploadTab({
  photo,
  onPhoto,
}: {
  photo: Photo | null;
  onPhoto: (photo: Photo | null) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [fitting, setFitting] = useState(false);
  const pick = async (picked: File | undefined) => {
    if (!picked) return;
    setFitting(true);
    try {
      const file = await fitCoverImage(picked);
      const src = URL.createObjectURL(file);
      const image = new Image();
      image.src = src;
      await image.decode();
      onPhoto({
        color: averageColor(image),
        file,
        ratio: image.naturalWidth / image.naturalHeight,
        src,
        x: 0.5,
        y: 0.5,
      });
    } catch (error) {
      userToast({
        title: errorCopy(error, m.image_unreadable()),
        variant: 'error',
      });
    } finally {
      setFitting(false);
    }
  };
  const { dropHandlers, over } = useFileDrop(
    fitting ? undefined : (files) => void pick(files[0])
  );
  const chooser = (
    <input
      accept={IMAGE_ACCEPT}
      className="hidden"
      onChange={(event) => {
        void pick(event.target.files?.[0]);
        event.target.value = '';
      }}
      ref={input}
      type="file"
    />
  );
  if (photo?.ratio)
    return (
      <div className="flex flex-col gap-3.5" {...dropHandlers}>
        <FocalFrame
          onMove={(x, y) => onPhoto({ ...photo, x, y })}
          photo={{ ...photo, ratio: photo.ratio }}
        />
        <div className="flex flex-wrap gap-2">
          <Button
            disabled={fitting}
            iconLeft="refresh"
            onClick={() => input.current?.click()}
            size="sm"
            type="button"
            variant="outline"
          >
            {m.cover_replace_image()}
          </Button>
          <Button
            iconLeft="trash"
            onClick={() => onPhoto(null)}
            size="sm"
            type="button"
            variant="danger-outline"
          >
            {m.cover_remove_image()}
          </Button>
        </div>
        {chooser}
      </div>
    );
  return (
    <div
      className={cn(
        'flex h-51.5 flex-col items-center justify-center gap-2.5 rounded-card border-[1.5px] border-line-strong border-dashed transition-colors',
        over && 'border-solid-accent-1 bg-tint-accent-1/60'
      )}
      {...dropHandlers}
    >
      {photo || fitting ? (
        <Spinner className="size-6" />
      ) : (
        <>
          <Icon className="size-6.5 text-fg-muted" name="image" />
          <span className="t-body font-semibold">{m.cover_drop()}</span>
          <Button
            iconLeft="upload"
            onClick={() => input.current?.click()}
            size="sm"
            type="button"
            variant="outline"
          >
            {m.cover_choose_image()}
          </Button>
        </>
      )}
      {chooser}
    </div>
  );
}

/**
 * Picks a card's cover (board PickCovers): on Covers every style on the left
 * drawn in the chosen colour, and on the right the card as it will look, the
 * style's own variants, its colours and Shuffle; on Upload an image of one's
 * own, placed in the card's frame. Nothing changes until Use cover, which
 * uploads a new image, then saves (`onChange`, null removing the cover) and
 * closes once that resolves. Mount it when it opens: it starts from `value`.
 * Without `upload` (a workspace not made yet) there is no Upload tab.
 */
export function CoverPicker({
  open,
  onOpenChange,
  value,
  onChange,
  ownerId,
  name,
  preview,
  upload,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  value: CoverConfig | null;
  onChange: (next: CoverConfig | null) => unknown;
  ownerId: string;
  /** The item's name, which Big type draws. */
  name: string;
  /** The card as it will look with the cover, or with none (null). */
  preview: (cover: CoverConfig | null) => ReactNode;
  /** Uploads a fitted image as the item's cover image; answers its asset. */
  upload?: (file: File) => Promise<string>;
}) {
  const saved = value?.style === 'image' ? value : null;
  const [tab, setTab] = useState<'covers' | 'upload'>(
    saved && upload ? 'upload' : 'covers'
  );
  const [draft, setDraft] = useState<CoverConfig>(() =>
    value && value.style !== 'image' ? value : withStyle('symbols', null)
  );
  const [photo, setPhoto] = useState<Photo | null>(() =>
    saved?.imageUrl
      ? {
          asset: saved.asset,
          color: saved.color,
          src: saved.imageUrl,
          // The server's Cover.Check guarantees an image's focal point.
          x: saved.x!,
          y: saved.y!,
        }
      : null
  );
  const [saving, setSaving] = useState(false);
  // The saved image's shape, read once it loads; one that fails to load (a
  // lapsed link) leaves the drop box to pick another.
  const src = photo?.src;
  const measured = !!photo?.ratio;
  useEffect(() => {
    if (!src || measured) return;
    const image = new Image();
    image.onload = () =>
      setPhoto((current) =>
        current?.src === src
          ? { ...current, ratio: image.naturalWidth / image.naturalHeight }
          : current
      );
    image.onerror = () =>
      setPhoto((current) => (current?.src === src ? null : current));
    image.src = src;
    return () => {
      image.onload = null;
      image.onerror = null;
    };
  }, [measured, src]);
  // Picked images' local links go when the picker closes, all but the one
  // Use cover handed to `onChange`: its caller keeps it (revokeLocalImage).
  const links = useRef(new Set<string>());
  const handedOut = useRef<string | undefined>(undefined);
  useEffect(() => {
    const created = links.current;
    return () => {
      for (const link of created)
        if (link !== handedOut.current) URL.revokeObjectURL(link);
    };
  }, []);
  // Nothing saves once the picker is gone.
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const onPhoto = (next: Photo | null) => {
    if (next?.file) links.current.add(next.src);
    setPhoto(next);
  };
  const style = tab === 'covers' ? draft.style : null;
  const entry = STYLES.find((item) => item.style === style);
  const picked: CoverConfig | null =
    tab === 'covers'
      ? draft
      : photo
        ? {
            asset: photo.asset ?? '',
            color: photo.color,
            imageUrl: photo.src,
            style: 'image',
            x: photo.x,
            y: photo.y,
          }
        : null;
  const phone = useIsPhone();
  // Closing waits while Use cover or Remove cover saves.
  const close = (next: boolean) => {
    if (!saving) onOpenChange(next);
  };
  const save = async () => {
    if (!picked) return;
    setSaving(true);
    try {
      let next = picked;
      if (photo?.file && upload) {
        let asset: string;
        try {
          asset = await upload(photo.file);
        } catch (error) {
          userToast({
            title: errorCopy(error, m.cover_upload_failed()),
            variant: 'error',
          });
          return;
        }
        // Uploaded once: a save that fails is tried again with this asset.
        setPhoto({ ...photo, asset, file: undefined });
        next = { ...picked, asset };
      }
      if (!mounted.current) return;
      await onChange(next);
      if (next.imageUrl && links.current.has(next.imageUrl))
        handedOut.current = next.imageUrl;
      onOpenChange(false);
    } catch {
      // The save's mutation reports it; the picker stays open to try again.
    } finally {
      setSaving(false);
    }
  };
  const useButton = (
    <Button
      disabled={!picked || saving}
      onClick={() => void save()}
      size="lg"
      type="button"
      variant="accent"
    >
      {saving ? <Spinner /> : m.cover_use()}
    </Button>
  );
  return (
    <Dialog onOpenChange={close} open={open}>
      <DialogContent
        aria-describedby={undefined}
        className="max-w-[912px]"
        showCloseButton={!saving}
      >
        <DialogTitle
          action={phone && useButton}
          className="shrink-0 pr-8"
          closeDisabled={saving}
        >
          {m.cover_choose()}
        </DialogTitle>
        {upload && (
          <Tabs
            className="mt-1 shrink-0"
            onChange={(next) => setTab(next as 'covers' | 'upload')}
            tabs={[
              { label: m.cover_tab_covers(), value: 'covers' },
              { label: m.cover_tab_upload(), value: 'upload' },
            ]}
            value={tab}
          />
        )}
        <div className="mt-4 flex flex-col gap-5 md:flex-row">
          <div className="md:w-[46%] md:shrink-0">
            {tab === 'covers' ? (
              <div className="grid grid-cols-2 content-start gap-2">
                {STYLES.map((item) => (
                  <div className="flex min-w-0 flex-col gap-1" key={item.style}>
                    <CoverTile
                      cover={withStyle(item.style, draft)}
                      label={item.label()}
                      name={name}
                      onClick={() => setDraft(withStyle(item.style, draft))}
                      ownerId={ownerId}
                      selected={item.style === draft.style}
                      tall
                    />
                    <span className="t-meta truncate px-1 font-semibold">
                      {item.label()}
                    </span>
                  </div>
                ))}
              </div>
            ) : (
              <UploadTab onPhoto={onPhoto} photo={photo} />
            )}
          </div>
          <div className="hidden w-px bg-line md:block" />
          <div className="flex min-w-0 flex-1 flex-col gap-3">
            <div className="pointer-events-none">{preview(picked)}</div>
            {entry && entry.variants.length > 0 && entry.heading && (
              <div className="flex flex-col gap-1.5">
                <span className="t-label text-fg-muted uppercase">
                  {entry.heading()}
                </span>
                <div
                  className={cn(
                    'grid gap-1.5',
                    entry.variants.length > 3
                      ? 'max-h-44 grid-cols-4 overflow-auto pr-1'
                      : 'grid-cols-3'
                  )}
                >
                  {entry.variants.map((variant, i) => {
                    const label =
                      variant.label?.() ?? m.cover_pattern_n({ n: i + 1 });
                    return (
                      <div
                        className="flex min-w-0 flex-col gap-1"
                        key={variant.kind ?? variant.pattern}
                      >
                        <CoverTile
                          cover={withStyle(entry.style, draft, variant)}
                          label={label}
                          name={name}
                          onClick={() =>
                            setDraft(withStyle(entry.style, draft, variant))
                          }
                          ownerId={ownerId}
                          selected={
                            variant.kind
                              ? variant.kind === draft.kind
                              : variant.pattern === draft.pattern
                          }
                        />
                        {variant.label && (
                          <span className="t-meta truncate px-1">{label}</span>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
            {entry && (
              <div className="flex flex-col gap-1.5">
                <span className="t-label text-fg-muted uppercase">
                  {m.cover_color()}
                </span>
                <div className="flex items-center gap-2">
                  <div className="flex flex-wrap gap-2">
                    {palette(entry.style).map(({ color, name: label }) => (
                      <button
                        aria-label={label()}
                        aria-pressed={draft.color === color}
                        className={cn(
                          'size-5.5 rounded-full border border-line outline-none focus-visible:ring-2 focus-visible:ring-tint-accent-1-fg',
                          draft.color === color &&
                            'ring-2 ring-fg ring-offset-2 ring-offset-overlay'
                        )}
                        key={color}
                        onClick={() => setDraft({ ...draft, color })}
                        style={{ backgroundColor: color }}
                        type="button"
                      />
                    ))}
                  </div>
                  <Button
                    className="ml-auto"
                    onClick={() => setDraft({ ...draft, seed: randomSeed() })}
                    size="sm"
                    type="button"
                    variant="ghost-hover"
                  >
                    <Icon name="shuffle" />
                    {m.cover_shuffle()}
                  </Button>
                </div>
              </div>
            )}
          </div>
        </div>
        {(value || !phone) && (
          <DialogFooter className="shrink-0 flex-row">
            {value && (
              <Button
                disabled={saving}
                onClick={() => {
                  setSaving(true);
                  Promise.resolve(onChange(null))
                    .then(() => onOpenChange(false))
                    .catch(() => {})
                    .finally(() => setSaving(false));
                }}
                size="lg"
                type="button"
                variant="danger-light"
              >
                {m.cover_remove()}
              </Button>
            )}
            {!phone && (
              <>
                <DialogCancel disabled={saving} />
                {useButton}
              </>
            )}
          </DialogFooter>
        )}
      </DialogContent>
    </Dialog>
  );
}
