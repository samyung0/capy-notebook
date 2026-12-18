import { rebasePlot } from '@/features/notes/blocks/rebase';
import { PlotDialog } from '@/features/notes/blocks/VisualBlockDialog';
import { BlockDialog } from '@/features/questions/BlockDialog';
import type { FigureBinding } from '@/features/questions/figureBinding';
import type { PlotBlock } from '@/features/questions/types';

export default function FigureEditor({
  binding,
  draft,
  insert,
  onClose,
}: {
  binding: FigureBinding | null;
  draft?: PlotBlock;
  insert: (block: PlotBlock) => void;
  onClose: () => void;
}) {
  if (draft)
    return <PlotDialog block={draft} onClose={onClose} onSave={insert} />;
  const block = binding?.read()?.block;
  if (!binding || !block) return null;
  if (block.type === 'plot')
    return (
      <PlotDialog
        block={block}
        onClose={onClose}
        onSave={(saved, base) => {
          const current = binding.read()?.block;
          if (current?.type === 'plot') {
            const { type, ...fields } = rebasePlot(base, saved, current);
            binding.setFields({
              description: undefined,
              lines: undefined,
              marks: undefined,
              unit: undefined,
              ...fields,
            });
          }
        }}
      />
    );
  return (
    <BlockDialog
      bank={false}
      binding={binding}
      block={block}
      onClose={onClose}
    />
  );
}
