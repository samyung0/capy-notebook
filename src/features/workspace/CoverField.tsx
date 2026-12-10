import { type ReactNode, useEffect, useRef, useState } from 'react';
import type { CoverConfig } from '@/api/types';
import { Button } from '@/components/ui/Button';
import { CoverArt, useCoverPaint } from '@/components/ui/CoverArt';
import { m } from '@/i18n';
import { cn } from '@/lib/cn';
import { localImage } from '@/lib/coverArt';
import { CoverPicker } from './CoverPicker';

/**
 * A cover in a details form (a workspace's card, a material's banner): the
 * cover with Change, or Choose alone. Both rows are h-14, so picking or
 * removing one moves nothing below it. With `upload` (a saved item) it may
 * take an uploaded image, which uploads at Use cover and saves with the form;
 * until then its strip and the picker show the picked image's local link,
 * which this field keeps until another cover replaces it or the form closes.
 * `banner` says banner for cover and adds Remove beside Change.
 */
export function CoverField({
  banner = false,
  value,
  onChange,
  ownerId,
  name,
  preview,
  disabled,
  upload,
}: {
  banner?: boolean;
  value: CoverConfig | null;
  onChange: (next: CoverConfig | null) => void;
  ownerId: string;
  name: string;
  /** The picker's preview of a cover (null: none). */
  preview: (cover: CoverConfig | null) => ReactNode;
  disabled?: boolean;
  upload?: (file: File) => Promise<string>;
}) {
  const [open, setOpen] = useState(false);
  const owned = useRef<string | undefined>(undefined);
  useEffect(
    () => () => {
      if (owned.current) URL.revokeObjectURL(owned.current);
    },
    []
  );
  const change = (next: CoverConfig | null) => {
    const link = localImage(next);
    if (owned.current && owned.current !== link)
      URL.revokeObjectURL(owned.current);
    owned.current = link;
    onChange(next);
  };
  return (
    <div className="flex h-14 items-center gap-4">
      {value && (
        <CoverStrip
          banner={banner}
          cover={value}
          name={name}
          ownerId={ownerId}
        />
      )}
      <Button
        disabled={disabled}
        onClick={() => setOpen(true)}
        size={value ? 'sm' : 'md'}
        type="button"
        variant="outline"
      >
        {banner
          ? value
            ? m.item_banner_change()
            : m.item_banner_choose()
          : value
            ? m.cover_change()
            : m.cover_choose()}
      </Button>
      {banner && value && (
        <Button
          disabled={disabled}
          onClick={() => change(null)}
          size="sm"
          type="button"
          variant="ghost-hover"
        >
          {m.action_remove()}
        </Button>
      )}
      {open && (
        <CoverPicker
          name={name}
          onChange={change}
          onOpenChange={setOpen}
          open
          ownerId={ownerId}
          preview={preview}
          upload={upload}
          value={value}
        />
      )}
    </div>
  );
}

function CoverStrip({
  banner,
  cover,
  name,
  ownerId,
}: {
  banner: boolean;
  cover: CoverConfig;
  name: string;
  ownerId: string;
}) {
  const paint = useCoverPaint(ownerId, name, cover);
  return (
    // A banner's swatch is a fixed sample (board EditDialog); a card's fills the row.
    <span
      className={cn(
        'relative h-full min-w-0 overflow-hidden rounded-button',
        banner ? 'w-[120px] flex-none' : 'flex-1'
      )}
    >
      <CoverArt paint={{ ...paint, shade: false }} />
    </span>
  );
}
