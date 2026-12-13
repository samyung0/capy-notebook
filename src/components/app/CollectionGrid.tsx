import type { ComponentProps } from 'react';
import { cn } from '@/lib/cn';

/** Add a column before cards grow past 360px. Workspace tags need more
 * room on phones, while Explore can show two cards side by side. */
export function CollectionGrid({
  workspaces = false,
  className,
  ...props
}: ComponentProps<'div'> & { workspaces?: boolean }) {
  return (
    <div className="@container/items w-full">
      <div
        className={cn(
          'grid w-full @min-[1100px]/items:grid-cols-[repeat(auto-fill,minmax(260px,1fr))] @min-[730px]/items:grid-cols-3 grid-cols-[minmax(0,360px)] justify-center',
          workspaces
            ? '@min-[400px]/items:grid-cols-2 gap-2.5 flat:sm:gap-3 sm:gap-4'
            : '@min-[280px]/items:grid-cols-2 @min-[440px]/items:gap-5 gap-3',
          className
        )}
        {...props}
      />
    </div>
  );
}
