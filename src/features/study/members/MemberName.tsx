import type { MemberProgress } from '@/api/types';
import { Avatar } from '@/components/ui/Avatar';
import { cn } from '@/lib/cn';
export function MemberName({
  member,
  onOpen,
  small,
}: {
  member: Pick<MemberProgress, 'name' | 'avatarUrl'>;
  onOpen?: () => void;
  /** A 24px avatar, for the Overview's 36px rows. */
  small?: boolean;
}) {
  return (
    <span
      className={cn('flex min-w-0 items-center', small ? 'gap-2' : 'gap-2.5')}
      title={member.name}
    >
      <Avatar
        aria-hidden
        className={cn(
          'shrink-0 text-xs',
          small ? 'size-6 text-[10px]' : 'size-7.5'
        )}
        name={member.name}
        src={member.avatarUrl || undefined}
      />
      {onOpen ? (
        <button
          className="min-w-0 truncate rounded-sm text-left font-semibold outline-none focus-visible:ring-2 focus-visible:ring-action"
          onClick={(event) => {
            event.stopPropagation();
            onOpen();
          }}
          type="button"
        >
          {member.name}
        </button>
      ) : (
        <span className="min-w-0 truncate font-semibold">{member.name}</span>
      )}
    </span>
  );
}
