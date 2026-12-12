import type { ReactElement } from 'react';
import { BlockToolbar } from '@/components/ui/BlockToolbar';
import { Popover, PopoverTrigger } from '@/components/ui/Popover';
import { ToolbarPopoverContent as PopoverContent } from '@/components/ui/ToolbarPopover';
import { EditorIcon } from '@/features/notes/EditorIcon';
import type { NoteEditorInstance } from '@/features/notes/insertEditorNode';
import {
  insertInlineEquation,
  insertMathTemplate,
  MATH_TEMPLATES,
} from '@/features/notes/mathInsert';
import { ToolbarButton } from '@/features/notes/toolbar/ToolbarButton';
import { m } from '@/i18n';

/** The toolbar's Σ: an inline formula and the common templates, which go
 * into the formula being edited. The note toolbar and the question text
 * editor share it; a learner's answer opens it from its Formula button
 * (`trigger`). */
export function ToolbarMathMenu({
  editor,
  label,
  trigger,
}: {
  editor: NoteEditorInstance;
  label: string;
  trigger?: ReactElement;
}) {
  return (
    <Popover>
      <PopoverTrigger asChild>
        {trigger ?? (
          <ToolbarButton label={label}>
            <EditorIcon name="sigma" />
          </ToolbarButton>
        )}
      </PopoverTrigger>
      <PopoverContent
        className="ignore-click-outside/toolbar w-auto p-0"
        onCloseAutoFocus={(event) => event.preventDefault()}
        onOpenAutoFocus={(event) => event.preventDefault()}
      >
        <BlockToolbar className="border-0 shadow-none">
          <ToolbarButton
            label={m.editor_math_new()}
            onClick={() => insertInlineEquation(editor)}
          >
            <EditorIcon name="plus" />
          </ToolbarButton>
          {MATH_TEMPLATES.map(([glyph, tex, title]) => (
            <ToolbarButton
              className="w-auto min-w-(--toolbar-button) px-1"
              key={tex}
              label={title()}
              onClick={() => insertMathTemplate(editor, tex)}
            >
              {glyph}
            </ToolbarButton>
          ))}
        </BlockToolbar>
      </PopoverContent>
    </Popover>
  );
}
