import { useClerk } from '@clerk/react';
import { Link, useNavigate } from '@tanstack/react-router';
import { USE_MSW } from '@/api/auth';
import { useMe } from '@/api/hooks';
import { Avatar } from '@/components/ui/Avatar';
import { BASE_BUTTON_STYLE } from '@/components/ui/Button';
import { Skeleton } from '@/components/ui/feedback';
import { IconButton } from '@/components/ui/IconButton';
import { Menu, type MenuItem } from '@/components/ui/Menu';
import { PendingDot } from '@/components/ui/PendingDot';
import { m } from '@/i18n';
import { settingsLink } from '@/lib/accountSettings';
import { cn } from '@/lib/cn';
import { ProfilePillButton } from './ProfilePillButton';
import { useThemeDrawer } from './themeDrawerSearch';

const CLERK_ACTIVE = !USE_MSW && !!import.meta.env.VITE_CLERK_PUBLISHABLE_KEY;

type Trigger = 'avatar' | 'own' | 'row';

/** The account menu (Settings, Billing, Theme, Log out) behind the
 * sidebar's profile row, the phone avatar or your avatar at the foot of the
 * workspace rail (the row and the rail open it upwards; the rail puts it
 * under the workspace's own section). */
type ProfileMenuProps = {
  dot?: boolean;
  /** Adds a Notifications item first (the phone avatar and the workspace
   * rail, which have no bell). */
  notifications?: boolean;
  trigger: Trigger;
  /** A section above the account items, titled with the workspace name;
   * the account items then sit under a Profile heading. */
  workspace?: { items: MenuItem[]; name: string };
};

export function ProfileMenu(props: ProfileMenuProps) {
  if (!CLERK_ACTIVE) return <ProfileMenuInner {...props} />;
  return <ClerkProfileMenu {...props} />;
}

function ClerkProfileMenu(props: ProfileMenuProps) {
  const { signOut } = useClerk();
  return <ProfileMenuInner onLogout={() => void signOut()} {...props} />;
}

/** The phone nav drawer's foot: avatar and name linking to account settings,
 * and a log out button, no menu. */
export function ProfileRow({ onNavigate }: { onNavigate?: () => void }) {
  if (!CLERK_ACTIVE) return <ProfileRowInner onNavigate={onNavigate} />;
  return <ClerkProfileRow onNavigate={onNavigate} />;
}

function ClerkProfileRow({ onNavigate }: { onNavigate?: () => void }) {
  const { signOut } = useClerk();
  return (
    <ProfileRowInner onLogout={() => void signOut()} onNavigate={onNavigate} />
  );
}

function ProfileRowInner({
  onLogout,
  onNavigate,
}: {
  onLogout?: () => void;
  onNavigate?: () => void;
}) {
  const { data: me, isPending } = useMe({ errorBoundary: false });
  return (
    <div className="flex h-9 w-full items-center gap-1">
      <Link
        aria-label={m.settings_tab_account()}
        className={cn(
          BASE_BUTTON_STYLE,
          'h-full min-w-0 flex-1 justify-start gap-2.5 px-2 text-fg hover:bg-page-hover'
        )}
        onClick={onNavigate}
        preload="intent"
        {...settingsLink('account')}
      >
        <ProfileIdentity
          avatarUrl={me?.avatarUrl}
          name={me?.name}
          pending={isPending}
        />
      </Link>
      <IconButton
        className="shrink-0"
        icon="logout"
        label={m.profile_menu_logout()}
        onClick={onLogout}
        size="sm"
        variant="danger-light"
      />
    </div>
  );
}

/** `dot` marks unread notifications on the avatar trigger. */
function ProfileMenuInner({
  dot,
  onLogout,
  notifications,
  trigger,
  workspace,
}: ProfileMenuProps & { onLogout?: () => void }) {
  const { data: me, isPending } = useMe({ errorBoundary: false });
  const navigate = useNavigate();
  const themeDrawer = useThemeDrawer();
  const upwards = trigger === 'own' || trigger === 'row';

  const account: MenuItem[] = [
    ...(notifications
      ? [
          {
            dot,
            icon: 'bell' as const,
            label: m.notifications_title(),
            onClick: () => navigate({ to: '/notifications' }),
          },
        ]
      : []),
    {
      icon: 'settings',
      label: m.profile_menu_settings(),
      onClick: () => navigate(settingsLink()),
    },
    {
      icon: 'chart',
      label: m.profile_menu_billing(),
      onClick: () => navigate({ to: '/billing' }),
    },
    {
      icon: 'palette',
      label: m.settings_theme(),
      onClick: () => themeDrawer.setOpen(true),
    },
    {
      danger: true,
      icon: 'logout',
      label: m.profile_menu_logout(),
      onClick: onLogout,
      separated: !!workspace?.items.length,
    },
  ];
  const items: MenuItem[] = workspace?.items.length
    ? [
        ...workspace.items.map((item, i) =>
          i === 0 ? { ...item, heading: workspace.name } : item
        ),
        ...account.map((item, i) =>
          i === 0
            ? { ...item, heading: m.profile_menu_profile(), separated: true }
            : item
        ),
      ]
    : account;

  return (
    <Menu
      align={upwards ? 'start' : 'end'}
      className={upwards ? 'min-w-56' : undefined}
      items={items}
      side={upwards ? 'top' : undefined}
      trigger={
        trigger === 'row' ? (
          <ProfileRowButton
            avatarUrl={me?.avatarUrl}
            name={me?.name}
            pending={isPending}
          />
        ) : trigger === 'own' ? (
          <OwnAvatarButton
            aria-label={m.workspace_account_menu()}
            avatarUrl={me?.avatarUrl}
            dot={dot}
            name={me?.name}
            pending={isPending}
          />
        ) : (
          <ProfilePillButton
            avatarUrl={me?.avatarUrl}
            dot={dot}
            name={me?.name}
            pending={isPending}
            variant="avatar"
          />
        )
      }
    />
  );
}

/** The sidebar's foot: your avatar and name, opening the profile menu
 * upwards. In the 62px rail only the avatar shows. */
function ProfileRowButton({
  avatarUrl,
  name,
  pending,
  ...props
}: React.ComponentProps<'button'> & {
  avatarUrl?: string;
  name?: string;
  pending: boolean;
}) {
  return (
    <button
      // Named by the name it shows; the label only while that is loading.
      aria-label={name ? undefined : m.profile_menu_account()}
      className={cn(
        BASE_BUTTON_STYLE,
        'flex h-9 w-full min-w-10.5 items-center justify-start gap-2.5 overflow-hidden px-2 text-fg hover:bg-page-hover sm:h-8'
      )}
      type="button"
      {...props}
    >
      <ProfileIdentity avatarUrl={avatarUrl} name={name} pending={pending} />
    </button>
  );
}

/** Your avatar and name in a profile row. */
function ProfileIdentity({
  avatarUrl,
  name,
  pending,
}: {
  avatarUrl?: string;
  name?: string;
  pending: boolean;
}) {
  return pending ? (
    <>
      <Skeleton className="size-6.5 shrink-0 rounded-full" />
      <Skeleton className="h-4 min-w-0 flex-1" />
    </>
  ) : (
    <>
      <Avatar
        aria-hidden
        className="size-6.5 shrink-0 text-[10.4px]"
        name={name}
        src={avatarUrl}
      />
      <span
        className="t-body min-w-0 flex-1 translate-y-px truncate text-left font-bold leading-none"
        data-label
        title={name}
      >
        {name ?? '—'}
      </span>
    </>
  );
}

/** Your avatar at the foot of the workspace rail, the menu trigger, with the
 * unread dot. */
function OwnAvatarButton({
  avatarUrl,
  className,
  dot,
  name,
  pending = false,
  ...props
}: React.ComponentProps<'button'> & {
  avatarUrl?: string;
  dot?: boolean;
  name?: string;
  pending?: boolean;
}) {
  return (
    <button
      aria-busy={pending}
      className={cn(
        'relative size-11 shrink-0 cursor-pointer rounded-full outline-none focus-visible:outline-2 focus-visible:outline-action focus-visible:outline-offset-2',
        className
      )}
      title={name}
      type="button"
      {...props}
    >
      {pending ? (
        <Skeleton className="size-11 rounded-full" />
      ) : (
        <Avatar
          aria-hidden
          className="size-11 text-sm"
          name={name}
          src={avatarUrl}
        />
      )}
      {dot && <PendingDot className="top-0 right-0" />}
    </button>
  );
}
