import { Link, useRouterState } from '@tanstack/react-router';
import { Fragment, useCallback, useEffect, useMemo, useState } from 'react';
import { useMediaQuery } from 'usehooks-ts';
import { useTodo, useUnreadNotificationCount } from '@/api/hooks';
import { useBankPublicOnly } from '@/api/itemBanks';
import { Icon, type IconName } from '@/components/ui/Icon';
import { PendingDot } from '@/components/ui/PendingDot';
import { GettingStartedRow } from '@/features/guide/GettingStartedRow';
import { todoCount } from '@/features/study/assignments/todoRows';
import { m } from '@/i18n';
import { cn } from '@/lib/cn';
import { features } from '@/lib/features';
import { swallowPressClick } from '@/lib/swallowPressClick';
import { whenIdle } from '@/lib/whenIdle';
import { useFrosted } from '@/theme/theme';
import { BASE_BUTTON_STYLE } from '../ui/Button';
import { Card } from '../ui/Card';
import { Drawer, DrawerContent, DrawerTrigger } from '../ui/Drawer';
import { IconButton } from '../ui/IconButton';
import { LogoMark } from '../ui/Logo';
import { ProfileMenu, ProfileRow } from './ProfileMenu';
import { SearchDialog } from './SearchDialog';

interface NavItem {
  exact?: boolean;
  icon: IconName;
  label: string;
  to: string;
}

function items(): {
  sections: { label: string; items: NavItem[] }[];
  bottom: NavItem[];
} {
  return {
    bottom: [
      { icon: 'settings', label: m.profile_menu_settings(), to: '/settings' },
      { icon: 'chart', label: m.profile_menu_billing(), to: '/billing' },
    ],
    sections: [
      { items: general(), label: m.nav_section_general() },
      { items: tools(), label: m.nav_section_tools() },
      ...(features.questionBank
        ? [
            {
              items: [
                {
                  icon: 'quiz' as IconName,
                  label: m.question_ui_question_bank(),
                  to: '/qb',
                },
              ],
              label: m.nav_section_explore(),
            },
          ]
        : []),
    ],
  };
}

function general(): NavItem[] {
  return [
    { exact: true, icon: 'workspaces', label: m.nav_workspaces(), to: '/' },
    { icon: 'todo', label: m.nav_todo(), to: '/todo' },
    ...(features.learning
      ? [
          {
            icon: 'knowledge' as IconName,
            label: m.nav_study(),
            to: '/learning',
          },
        ]
      : []),
    ...(features.schedule
      ? [
          {
            icon: 'schedule' as IconName,
            label: m.nav_schedule(),
            to: '/schedule',
          },
        ]
      : []),
  ];
}

/** Explore sits under Notifications, above the Study section (Epo
 * 2026-12-06). */
function explore(): NavItem {
  return { icon: 'globe', label: m.nav_explore(), to: '/explore' };
}

function tools(): NavItem[] {
  return [
    // Chat across all the user's files (Epo 2026-10-27).
    { icon: 'ai', label: m.nav_agent(), to: '/chat' },
    // Canvases of one's own, and every workspace's (Epo 2026-11-10).
    { icon: 'shape', label: m.workspace_section_canvas(), to: '/canvas' },
    { icon: 'filesNav', label: m.nav_files(), to: '/files' },
    // Banks of one's own and shared with one (Epo 2026-12-03).
    { icon: 'archive', label: m.nav_question_banks(), to: '/question-banks' },
    ...(features.tasks
      ? [{ icon: 'todo' as IconName, label: m.nav_tasks(), to: '/tasks' }]
      : []),
  ];
}

function isActive(pathname: string, item: NavItem): boolean {
  if (item.exact) return pathname === item.to;
  return pathname === item.to || pathname.startsWith(item.to + '/');
}

const BANK_PAGE = /^\/question-banks\/([^/]+)\/?$/;

/** The bank a bank page's path names; none when its segment does not decode
 * (`/question-banks/%E0%A4`). */
function bankIdOf(pathname: string) {
  const segment = BANK_PAGE.exec(pathname)?.[1];
  if (!segment) return;
  try {
    return decodeURIComponent(segment);
  } catch {}
}

/** The path the nav marks: a bank reached only because it is public sits
 * under Explore, where it is found (board GalleryBank), while Explore is on. */
function useNavPath() {
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const publicOnly = useBankPublicOnly(
    features.explore ? bankIdOf(pathname) : undefined
  );
  return publicOnly ? '/explore' : pathname;
}

// Rows clip their own label so the 62px rail shows only the icon. The phone
// drawer keeps the taller row for touch. A touch tints a row without the
// buttons' shrink, which reads as a jump across a full-width row.
const ROW_CLASS =
  'flex h-9 w-full justify-start gap-3 overflow-hidden whitespace-nowrap px-3 leading-(--body-line-height) pointer-fine:active:-rotate-1 data-pressing:scale-100 sm:h-8';

/* The rail fades every `data-label` (row labels, the profile's name) in as it
   widens and out as it narrows. */
const RAIL_LABELS =
  '[&_[data-label]]:opacity-0 [&_[data-label]]:transition-opacity [&_[data-label]]:duration-(--motion-duration-fast) rail-open:[&_[data-label]]:opacity-100 group-hover/rail:[&_[data-label]]:delay-100';
const ROW_IDLE = 'font-medium text-fg hover:bg-page-hover';
// The rail spaces its icons out; the full sidebar keeps its rows close.
const rowGap = (rail: boolean) => (rail ? 'gap-2' : 'gap-1 sm:gap-0.5');
/** The rail's icons, larger on a narrower card, still centred in its 42px
 * (Epo 2026-11-24). */
const RAIL_ICON = 22;
const RAIL_ROW = 'px-2.5';

/** The rail's groups, which have no section labels, part with a line as wide
 * as its rows, as the one above its foot, widening with it (Epo 2026-11-24). */
function RailDivider() {
  return <div aria-hidden className="h-px w-full bg-line" />;
}

function Row({
  item,
  active,
  rail,
  onNavigate,
  unreadCount,
  dotLabel,
}: {
  item: NavItem;
  active: boolean;
  rail?: boolean;
  onNavigate?: () => void;
  /** Notifications' unread and To do's open count: the dot, and the count for
   * tests and screen readers. */
  unreadCount?: number;
  dotLabel?: (count: string) => string;
}) {
  return (
    <Link
      aria-label={unreadCount ? dotLabel?.(String(unreadCount)) : undefined}
      className={cn(
        BASE_BUTTON_STYLE,
        ROW_CLASS,
        rail && RAIL_ROW,
        active
          ? 'bg-action font-bold text-action-fg [--press-tint:0.22]'
          : ROW_IDLE
      )}
      data-unread-count={unreadCount}
      onClick={onNavigate}
      preload="intent"
      to={item.to}
    >
      <span className="relative shrink-0">
        <Icon name={item.icon} size={rail ? RAIL_ICON : 19} />
        {!!unreadCount && <PendingDot className="-top-1 -right-1" />}
      </span>
      <span className="translate-y-px font-semibold" data-label>
        {item.label}
      </span>
    </Link>
  );
}

/** A nav-style row that opens the search dialog. */
function SearchRow({ rail }: { rail: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        className={cn(BASE_BUTTON_STYLE, ROW_CLASS, rail && RAIL_ROW, ROW_IDLE)}
        onClick={() => setOpen(true)}
        type="button"
      >
        <Icon className="shrink-0" name="search" size={rail ? RAIL_ICON : 19} />
        <span className="translate-y-px font-semibold" data-label>
          {m.nav_search()}
        </span>
      </button>
      <SearchDialog open={open} setOpen={setOpen} />
    </>
  );
}

const NOTIFICATIONS = '/notifications';

/**
 * The app nav. With `account` it also carries search and notifications under
 * the app name and, at its foot, your profile row, which opens the profile
 * menu (Settings, Billing, Theme, Log out); in the phone drawer the row links
 * to account settings and has its own Log out button instead.
 *
 * `rail` is the 640–1023px sidebar: the same rows clipped to 62px, where a
 * row's icon already sits at the rail's centre, without section labels. On
 * hover (or keyboard focus, or while one of its menus is open) it widens over
 * the page to the full sidebar, so only its width animates.
 */
export function Sidebar({
  account = false,
  rail = false,
  className,
  onNavigate,
}: {
  account?: boolean;
  rail?: boolean;
  className?: string;
  onNavigate?: () => void;
}) {
  const pathname = useNavPath();
  const { data: unread } = useUnreadNotificationCount({
    errorBoundary: false,
  });
  // The To do row carries the same dot while anything is open (Epo 2026-11-08).
  const { data: todo } = useTodo({ errorBoundary: false });
  const open = todoCount(todo?.workspaces ?? []);
  const dot = (i: NavItem) =>
    i.to === '/todo'
      ? {
          dotLabel: (count: string) => m.todo_nav_count({ count }),
          unreadCount: open,
        }
      : {};
  const nav = items();
  const exploreItem = features.explore ? explore() : undefined;
  const withAccount = rail || account;
  const frosted = useFrosted('left');

  const body = (
    <nav aria-label={m.a11y_main_navigation()}>
      {rail ? (
        // The logo smokes out as the rail widens and the app name fades in
        // in line with the row icons, as on the full sidebar; narrowing drops
        // the name at once and the logo fades back.
        <div className="relative flex items-center px-0.75 pb-3">
          <span className="motion-smoke rail-open:motion-smoked shrink-0 group-hover/rail:delay-100">
            <LogoMark size={36} />
          </span>
          <p className="t-card-title absolute top-1 left-2.5 whitespace-nowrap font-extrabold tracking-tight opacity-0 rail-open:opacity-100 transition-opacity duration-0 rail-open:duration-(--motion-duration-fast) group-hover/rail:delay-(--motion-duration-fast)">
            {m.app_name()}
          </p>
        </div>
      ) : (
        <div className="flex items-center justify-between px-3 pt-1 pb-5">
          <p className="t-card-title font-extrabold tracking-tight">
            {m.app_name()}
          </p>
          {onNavigate && (
            // The drawer's swipe handle adds 12px past the card's right
            // edge; pull the X out so its glyph sits as far from the
            // drawer's edge as the title does from the left.
            <IconButton
              className="-mr-4.5"
              icon="x"
              label={m.action_close()}
              onClick={onNavigate}
              size="sm"
              variant="ghost-hover"
            />
          )}
        </div>
      )}

      {withAccount && (
        <div
          className={cn('flex flex-col', rowGap(rail), rail ? 'mb-2' : 'mb-4')}
        >
          <SearchRow rail={rail} />
          <Row
            active={pathname === NOTIFICATIONS}
            dotLabel={(count) => m.notifications_unread_count({ count })}
            item={{
              icon: 'bell',
              label: m.notifications_title(),
              to: NOTIFICATIONS,
            }}
            onNavigate={onNavigate}
            rail={rail}
            unreadCount={unread?.count ?? 0}
          />
          {exploreItem && (
            <Row
              active={isActive(pathname, exploreItem)}
              item={exploreItem}
              onNavigate={onNavigate}
              rail={rail}
            />
          )}
        </div>
      )}

      {rail ? (
        <div className={cn('flex flex-col', rowGap(true))}>
          {nav.sections.map((section) => (
            <Fragment key={section.label}>
              <RailDivider />
              {section.items.map((i) => (
                <Row
                  active={isActive(pathname, i)}
                  item={i}
                  key={i.to}
                  rail
                  {...dot(i)}
                />
              ))}
            </Fragment>
          ))}
        </div>
      ) : (
        nav.sections.map((section, index) => (
          <div key={section.label}>
            <div
              className={cn(
                't-label px-3 pt-0 pb-1.5 text-fg-muted',
                index > 0 && 'mt-4'
              )}
            >
              {section.label}
            </div>
            <div className="flex flex-col gap-1 sm:gap-0.5">
              {section.items.map((i) => (
                <Row
                  active={isActive(pathname, i)}
                  item={i}
                  key={i.to}
                  onNavigate={onNavigate}
                  {...dot(i)}
                />
              ))}
            </div>
          </div>
        ))
      )}

      {/* The voice card (VoiceCard) is hidden for now (Epo 2026-12-04): its
          turning ring re-composited every frame and made the phone menu's
          slide miss 7-12 of its frames. */}
      <div className="mt-auto" />
      <div
        className={cn(
          // `line`, a shade over `divider`, shows on the page colour.
          'mt-3 flex flex-col border-line border-t pt-2',
          rowGap(rail)
        )}
      >
        {withAccount && (
          <GettingStartedRow
            className={cn(BASE_BUTTON_STYLE, ROW_CLASS, ROW_IDLE)}
            onNavigate={onNavigate}
          />
        )}
        {nav.bottom.map((i) => (
          <Row
            active={isActive(pathname, i)}
            item={i}
            key={i.to}
            onNavigate={onNavigate}
            rail={rail}
          />
        ))}
        {withAccount &&
          (onNavigate ? (
            // The phone drawer: a link to account settings and Log out.
            <ProfileRow onNavigate={onNavigate} />
          ) : (
            <div className="flex flex-col">
              <ProfileMenu trigger="row" />
            </div>
          ))}
      </div>
    </nav>
  );

  if (rail)
    return (
      // The hover area is the whole strip from the window edge to the page
      // panel; it reaches over the shell's 10px padding without taking layout
      // width (-mr). The 62px card sits 4px in from both, its rows centred in
      // the strip, and widens over the page. Frosted, it blurs the page it
      // covers.
      <div className="group/rail relative z-40 -mr-2.5 w-17.5 shrink-0">
        {/* Once the widening starts, the hover area is the full width at
            once, so moving right while the card still grows keeps it open.
            A pass across the rail under the 100ms delay never catches it. */}
        <div className="invisible absolute inset-y-2.5 left-1 w-52 transition-[visibility] duration-0 group-hover/rail:visible group-hover/rail:delay-100" />
        <Card
          asChild
          className={cn(
            RAIL_LABELS,
            'absolute inset-y-2.5 left-1 z-40 flex rail-open:w-52 w-[62px] items-stretch gap-0 overflow-y-auto overflow-x-hidden px-2.5 pt-4 pb-2.5 transition-[width,box-shadow] duration-(--motion-duration-fast) ease-(--motion-ease-smooth-out) group-hover/rail:shadow-pop group-hover/rail:delay-100',
            frosted && 'backdrop-blur-[16px]'
          )}
          data-frosted={frosted || undefined}
          radius="card-xl"
          theme="page"
        >
          {body}
        </Card>
      </div>
    );

  // Frosted over the page frame's paint in the shell (`.page-frame`) when the
  // Theme drawer picks the left panel; the phone drawer's copy is portalled
  // outside it and stays opaque.
  return (
    <Card
      asChild
      className={cn(
        'm-2.5 mr-0 ml-1 flex w-52 shrink-0 items-stretch gap-0 overflow-y-auto px-1.5 pt-4 pb-2.5',
        className
      )}
      data-frosted={frosted || undefined}
      radius="card-xl"
      theme="page"
    >
      {body}
    </Card>
  );
}

/**
 * The hamburger that slides the full nav in from the left; the drawer closes
 * itself whenever the route changes. With `account` (phones) the drawer
 * carries search, notifications and the profile; without it (next to the top
 * bar on the opened workspace) the drawer is nav only.
 */
export function MobileNavDrawer({
  account = false,
  className,
}: {
  account?: boolean;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  // The trigger hides from sm (rail) or lg (sidebar); close with it.
  const triggerGone = useMediaQuery(
    account ? '(min-width: 640px)' : '(min-width: 1024px)'
  );
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  // The nav is built once the page is idle and kept while closed, so a tap
  // only opens it: built at the tap it held that frame for 90-140 ms on a
  // phone, and the first open after a load lost its slide (Xiaomi 13T,
  // 2026-12-04). The element is kept too, so opening does not render it again.
  const [built, setBuilt] = useState(false);
  useEffect(() => {
    if (triggerGone || built) return;
    return whenIdle(() => setBuilt(true));
  }, [triggerGone, built]);
  const close = useCallback(() => setOpen(false), []);
  const nav = useMemo(
    () => (
      <Sidebar
        account={account}
        className="m-0 h-full w-full min-w-62 rounded-none bg-surface text-fg"
        onNavigate={close}
      />
    ),
    [account, close]
  );

  useEffect(() => {
    setOpen(false);
  }, [pathname]);

  useEffect(() => {
    if (triggerGone && open) {
      setOpen(false);
    }
  }, [triggerGone, open]);

  return (
    <Drawer
      onOpenChange={setOpen}
      open={open}
      showSwipeHandle
      swipeDirection="left"
    >
      {/* Opens on pointerdown like the menus; keyboard clicks open it too. */}
      <DrawerTrigger
        onPointerDown={(event) => {
          if (event.button !== 0 || event.ctrlKey) return;
          setOpen(true);
          swallowPressClick();
        }}
        render={
          <IconButton
            aria-label={m.a11y_open_navigation()}
            className={className}
            icon="menu"
            size="md"
            variant="outline"
          />
        }
      />
      <DrawerContent keepMounted={built}>{nav}</DrawerContent>
    </Drawer>
  );
}

/** The phone (below sm) top of a page, scrolling with it: the nav drawer's
 * menu button, then the profile menu behind an avatar a little larger than it
 * that carries the unread notifications dot; its Notifications item opens the
 * notifications page. */
export function PhoneTopRow({ className }: { className?: string }) {
  // Shared with the nav's own query, so this costs no extra request.
  const { data: unread } = useUnreadNotificationCount({
    errorBoundary: false,
  });
  return (
    <div
      className={cn('flex items-center justify-between sm:hidden', className)}
    >
      {/* On a frosted panel it shows the frost instead of painting over it. */}
      <MobileNavDrawer
        account
        className="frosted:bg-(--frost-fill) frosted:hover:bg-surface-hover-bg"
      />
      <ProfileMenu
        dot={(unread?.count ?? 0) > 0}
        notifications
        trigger="avatar"
      />
    </div>
  );
}
