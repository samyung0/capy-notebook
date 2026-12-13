import { Icon } from '@/components/ui/Icon';
import { m } from '@/i18n';
import { cn } from '@/lib/cn';
import { workspaceIconUrl } from '@/lib/icon-catalog';

/** A workspace's icon and name for table cells, wrapping to two lines: its
 * custom icon (`iconImageUrl`) or its catalog one. A workspace the viewer
 * cannot list (deleted, or the quiz is gone) has no icon. `lost`: the viewer no longer has access but still pays for the item
 * (uploader pays): the name shows red behind an error icon. */
export function WorkspaceCell({
  className,
  iconId,
  iconImageUrl,
  iconSrc,
  lost = false,
  name,
}: {
  className?: string;
  iconId?: string;
  iconImageUrl?: string;
  iconSrc?: string;
  lost?: boolean;
  name: string;
}) {
  return (
    <div
      className={cn(
        'flex min-w-0 items-center gap-2.5',
        lost && 'text-tint-error-fg',
        className
      )}
      title={lost ? m.files_lost_access() : undefined}
    >
      {lost ? (
        <Icon className="size-5 shrink-0" name="error" />
      ) : (
        (iconSrc || iconId) && (
          <img
            alt=""
            className="size-5 shrink-0 rounded-[5px] object-cover"
            height={20}
            src={
              iconSrc ?? (iconId && workspaceIconUrl({ iconId, iconImageUrl }))
            }
            width={20}
          />
        )
      )}
      <span className="wrap-break-word line-clamp-2">{name}</span>
    </div>
  );
}
