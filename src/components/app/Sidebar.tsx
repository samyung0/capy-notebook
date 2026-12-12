import { Link, useRouterState } from '@tanstack/react-router';
import { useCallback, useEffect, useMemo, useState } from 'react';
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

// The phone drawer keeps the taller row for touch. A touch tints a row without the
// buttons' shrink, which reads as a jump across a full-width row.
const ROW_CLASS =
  'flex h-9 w-full justify-start gap-3 overflow-hidden whitespace-nowrap px-3 leading-(--body-line-height) pointer-fine:active:-rotate-1 data-pressing:scale-100 sm:h-8 flat:gap-2 flat:px-2 flat:text-[13px] flat:lg:h-7';

const ROW_IDLE = 'font-medium text-fg hover:bg-page-hover';
const ROW_GAP = 'gap-1 sm:gap-0.5';

function Row({
  item,
  active,
  onNavigate,
  unreadCount,
  dotLabel,
}: {
  item: NavItem;
  active: boolean;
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
        active
          ? 'bg-action flat:bg-fg/10 font-bold flat:text-fg text-action-fg [--press-tint:0.22]'
          : ROW_IDLE
      )}
      data-unread-count={unreadCount}
      onClick={onNavigate}
      preload="intent"
      to={item.to}
    >
      <span className="relative shrink-0">
        <Icon name={item.icon} size={19} />
        {!!unreadCount && <PendingDot className="-top-1 -right-1" />}
      </span>
      <span className="flat:translate-y-0 translate-y-px flat:font-medium font-semibold">
        {item.label}
      </span>
    </Link>
  );
}

/** A nav-style row that opens the search dialog. */
function SearchRow() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        className={cn(BASE_BUTTON_STYLE, ROW_CLASS, ROW_IDLE)}
        onClick={() => setOpen(true)}
        type="button"
      >
        <Icon className="shrink-0" name="search" size={19} />
        <span
          className="flat:translate-y-0 translate-y-px flat:font-medium font-semibold"
          data-label
        >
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

 */
export function Sidebar({
  account = false,
  className,
  onNavigate,
}: {
  account?: boolean;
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
  const frosted = useFrosted('left');

  const body = (
    <nav aria-label={m.a11y_main_navigation()}>
      <div className="flex items-center justify-between flat:px-2 px-3 pt-1 flat:pb-4 pb-5">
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

      {account && (
        <div className={cn('mb-4 flex flex-col', ROW_GAP)}>
          <SearchRow />
          <Row
            active={pathname === NOTIFICATIONS}
            dotLabel={(count) => m.notifications_unread_count({ count })}
            item={{
              icon: 'bell',
              label: m.notifications_title(),
              to: NOTIFICATIONS,
            }}
            onNavigate={onNavigate}
            unreadCount={unread?.count ?? 0}
          />
          {exploreItem && (
            <Row
              active={isActive(pathname, exploreItem)}
              item={exploreItem}
              onNavigate={onNavigate}
            />
          )}
        </div>
      )}

      {nav.sections.map((section, index) => (
        <div key={section.label}>
          <div
            className={cn(
              't-label flat:px-2 px-3 pt-0 pb-1.5 text-fg-muted',
              index > 0 && 'mt-4'
            )}
          >
            {section.label}
          </div>
          <div className={cn('flex flex-col', ROW_GAP)}>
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
      ))}

      {/* The voice card (VoiceCard) is hidden for now (Epo 2026-12-04): its
          turning ring re-composited every frame and made the phone menu's
          slide miss 7-12 of its frames. */}
      <div className="mt-auto" />
      <div
        className={cn(
          // `line`, a shade over `divider`, shows on the page colour.
          'mt-3 flex flex-col border-line border-t pt-2',
          ROW_GAP
        )}
      >
        {account && (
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
          />
        ))}
        {account &&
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

  // Frosted over the page frame's paint in the shell (`.page-frame`) when the
  // Theme drawer picks the left panel; the phone drawer's copy is portalled
  // outside it and stays opaque.
  return (
    <Card
      asChild
      className={cn(
        'm-2.5 mr-0 ml-1 flex w-52 shrink-0 items-stretch gap-0 overflow-y-auto px-1.5 pt-4 pb-2.5 flat:lg:m-0 flat:lg:rounded-none flat:lg:border-line flat:lg:border-r flat:lg:pt-2.5',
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
  // The trigger hides from lg, where the sidebar shows; close with it.
  const triggerGone = useMediaQuery('(min-width: 1024px)');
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

/** The top of a page below lg, scrolling with it: the nav drawer's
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
      className={cn('flex items-center justify-between lg:hidden', className)}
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
