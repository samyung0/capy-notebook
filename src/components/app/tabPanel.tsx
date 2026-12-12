import type { ReactNode } from 'react';
import { InputTitle } from '@/components/ui/Input';
import { cn } from '@/lib/cn';

/** Body under a page's tabs, at the page gutter (`page-px`). It grows
 * with its content so the panel scrolls the header and tabs away with it.
 * Content stops at max-w-7xl unless `fill` (Learning and quiz pages run to
 * the gutter) or `narrow` (forms, whose inputs read badly that long). */
export function TabContent({
  children,
  centered,
  fill,
  narrow,
  pane,
}: {
  children: ReactNode;
  centered?: boolean;
  fill?: boolean;
  narrow?: boolean;
  /** In the workspace centre pane: page-px's steps (and the sm top
   * padding) by the pane's own width rather than the window's. */
  pane?: boolean;
}) {
  const body = (
    <div
      className={cn(
        !fill && (narrow ? 'max-w-[44rem]' : 'max-w-7xl'),
        centered && 'mx-auto'
      )}
    >
      {children}
    </div>
  );
  if (pane)
    return (
      <div className="@container/pane relative flex-1">
        <div className="@min-[40rem]/pane:px-6 px-4 @min-[40rem]/pane:pt-8 pt-5 pb-8">
          {body}
        </div>
      </div>
    );
  return (
    <div className="page-px relative flex-1 pt-5 pb-8 flat:sm:pt-5 sm:pt-8">
      {body}
    </div>
  );
}

export function TabHeader({
  title,
  description,
  badge,
}: {
  title: string;
  description?: ReactNode;
  badge?: ReactNode;
}) {
  return (
    <div className="flat:mb-4 mb-7 flex flex-col gap-1" data-slot="tab-header">
      <div className="flex items-center gap-2.5">
        <h2 className="t-card-title">{title}</h2>
        {badge}
      </div>
      {description && <p className="text-fg-secondary">{description}</p>}
    </div>
  );
}

/** Heading for a group of rows inside a tab's row column; the column's gap
 * spaces it, so it carries no margin of its own. */
export function SectionTitle({ title }: { title: string }) {
  return <h3 className="t-card-title">{title}</h3>;
}

/** Groups related SettingRows under an optional heading: a soft rounded card
 * in Capy (`capy-components.css`) and rows separated by rules in Flat. */
export function SettingGroup({
  title,
  children,
}: {
  title?: string;
  children: ReactNode;
}) {
  return (
    <section
      className="flex flex-col flat:gap-2 gap-6 [&+[data-slot=setting-group]]:border-divider [&+[data-slot=setting-group]]:border-t [&+[data-slot=setting-group]]:pt-6 flat:[&+[data-slot=setting-group]]:pt-4"
      data-slot="setting-group"
    >
      {title && <SectionTitle title={title} />}
      <div
        className="flex flex-col flat:gap-0 gap-6 flat:divide-y flat:divide-divider"
        data-slot="setting-group-body"
      >
        {children}
      </div>
    </section>
  );
}

/** Groups irreversible SettingRows. The red border marks the group from sm;
 * phones drop it to keep the row width. */
export function DangerZone({ children }: { children: ReactNode }) {
  return (
    <div className="flex flex-col gap-4 sm:rounded-card sm:border sm:border-solid-error/40 sm:p-4">
      {children}
    </div>
  );
}

/** Title on the left, control on the right. Phones put the hint on its own line
 * under both; wider screens keep it under the title. A control too wide to share
 * the line (a full-width picker) wraps under the title. `icon` leads the title
 * (a connected app's logo); a title may truncate itself. */
export function SettingRow({
  title,
  hint,
  icon,
  children,
}: {
  title: ReactNode;
  hint?: ReactNode;
  icon?: ReactNode;
  children: ReactNode;
}) {
  const text = (
    <div className="contents sm:flex sm:min-w-24 sm:flex-1 sm:basis-0 sm:flex-col sm:gap-1">
      <InputTitle className="min-w-24 flex-1 basis-0 *:min-w-0 sm:flex-none sm:basis-auto">
        {title}
      </InputTitle>
      {hint && (
        <p className="t-meta order-last basis-full text-fg-muted sm:order-none sm:basis-auto">
          {hint}
        </p>
      )}
    </div>
  );
  return (
    <div
      className={cn(
        'flex flex-wrap items-center justify-between gap-x-3 flat:py-2.5 sm:flex-nowrap sm:gap-6',
        hint ? 'gap-y-1' : 'gap-y-3'
      )}
      data-slot="setting-row"
    >
      {icon ? (
        <div className="contents sm:flex sm:min-w-0 sm:flex-1 sm:items-center sm:gap-3">
          {icon}
          {text}
        </div>
      ) : (
        text
      )}
      {children}
    </div>
  );
}
