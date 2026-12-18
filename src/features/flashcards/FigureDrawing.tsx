import {
  CategoryChart,
  type ChartFrameProps,
  ChartLegend,
} from '@/components/charts/CategoryChart';
import { PlotChart } from '@/components/charts/PlotChart';
import type { FigureBlock } from '@/features/figures/figureMap';
import { GraphView } from '@/features/questions/GraphView';

// Leave the title and legend at reading size. The SVG's viewBox fits
// the remaining space, including its ticks, even on a narrow card.
function CardFrame({ title, unit, legend, children }: ChartFrameProps) {
  return (
    <figure className="flex h-full w-full min-w-0 flex-col items-center text-center">
      {(title || unit) && (
        <figcaption className="mb-1 max-w-full shrink-0 truncate font-semibold text-sm">
          {title}
          {unit && (
            <span className="ml-2 font-normal text-fg-muted">{unit}</span>
          )}
        </figcaption>
      )}
      <div className="flex min-h-0 w-full flex-1 justify-center [&_svg]:h-full [&_svg]:w-full [&_svg]:min-w-0!">
        {children}
      </div>
      <div className="max-h-10 max-w-full shrink-0 overflow-hidden">
        <ChartLegend names={legend} />
      </div>
    </figure>
  );
}

export default function FigureDrawing({
  block,
  expanded,
}: {
  block: FigureBlock;
  expanded?: boolean;
}) {
  const frame = expanded ? undefined : CardFrame;
  switch (block.type) {
    case 'chart':
      return <CategoryChart data={block} frame={frame} />;
    case 'plot':
      return <PlotChart data={block} frame={frame} />;
    case 'graph':
      return <GraphView block={block} />;
  }
}
