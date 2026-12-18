import type { ReactNode } from 'react';
import { SimpleDialog, useIsPhone } from '@/components/ui/Dialog';
import { cn } from '@/lib/cn';
import { SettingsNav, type SettingsNavTab } from './SettingsNav';

export function SettingsDialog<T extends string>({
  title,
  tabs,
  first,
  picked,
  onChange,
  onBack,
  query,
  onQueryChange,
  open,
  onClose,
  closeOnNavigate,
  tall,
  contentClassName,
  children,
  dialogs,
}: {
  title: string;
  tabs: SettingsNavTab<T>[];
  first: T;
  picked: T | null | undefined;
  onChange: (value: T) => void;
  onBack: () => void;
  query?: string;
  onQueryChange?: (query: string) => void;
  open: boolean;
  onClose: () => void;
  closeOnNavigate?: boolean;
  tall: boolean;
  contentClassName?: string;
  children: ReactNode;
  dialogs?: ReactNode;
}) {
  const phone = useIsPhone();
  // A lone tab needs no list, and a phone's list is the whole page until a tab
  // is picked.
  const nav = tabs.length > 1;
  const page = phone && nav && picked;
  return (
    // Keep the height stable across tabs when the dialog has long sections.
    <SimpleDialog
      cardClassName={cn(tall && 'h-full')}
      cardScrollContainerClassName={cn(
        'sm:overflow-hidden',
        nav && 'sm:pl-3.5'
      )}
      className={cn('flex flex-col gap-0', tall && 'h-[88dvh]')}
      closeOnNavigate={closeOnNavigate}
      onBack={page ? onBack : undefined}
      onClose={onClose}
      // The dialog takes focus, not the search: a tablet's keyboard stays down.
      onOpenAutoFocus={(event) => {
        event.preventDefault();
        (event.currentTarget as HTMLElement).focus();
      }}
      open={open}
      title={page ? tabs.find((item) => item.value === picked)?.label : title}
      width={nav ? 880 : undefined}
    >
      <div className="flex min-h-0 flex-1 flex-col sm:mt-2 sm:flex-row">
        {nav && (
          <SettingsNav
            className={cn(
              // Left into the card's padding, so the tabs' text sits nearer
              // the title while their highlight keeps off the card's edge.
              'sm:-mb-6.5 sm:-ml-2 sm:w-48 sm:border-divider sm:border-r sm:pr-4 sm:pb-6.5',
              page && 'hidden'
            )}
            label={title}
            onChange={onChange}
            onQueryChange={onQueryChange}
            query={query}
            tabs={tabs}
            value={picked ?? (phone ? '' : first)}
          />
        )}
        {(!phone || !nav || picked) && (
          // To the card's edges from sm: its scrollbar and the General footer's
          // padding are the dialog's own. Agent activity's list scrolls by
          // itself, so on phones too the tab keeps to the page's height.
          <div
            className={cn(
              'min-w-0 flex-1 pt-2 sm:-mr-5.5 sm:-mb-6.5 sm:overflow-y-auto sm:pt-0.5 sm:pr-5.5 sm:pb-6.5',
              nav && 'sm:pl-4',
              contentClassName
            )}
            key={picked ?? first}
          >
            {children}
          </div>
        )}
      </div>
      {dialogs}
    </SimpleDialog>
  );
}
