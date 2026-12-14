import {
  PlateElement,
  type PlateElementProps,
  useReadOnly,
} from 'platejs/react';
import { useState } from 'react';
import { Button } from '@/components/ui/Button';
import { Popover, PopoverTrigger } from '@/components/ui/Popover';
import { FilmEmbed } from '@/features/films/FilmEmbed';
import { FilmSettings } from '@/features/films/FilmSettings';
import type { FilmElement as FilmNode } from '@/features/materials/document';
import { EditorIcon } from '@/features/notes/EditorIcon';
import { m } from '@/i18n';
import { ToolbarButton } from '../toolbar/ToolbarButton';
import { ToolbarPopoverContent } from '../toolbar/ToolbarPopover';
import { useOptionalNoteBlockDialogs } from './dialogContext';

export function FilmElement(props: PlateElementProps) {
  const { editor, element, path } = props;
  const readOnly = useReadOnly();
  const dialogs = useOptionalNoteBlockDialogs();
  const { id, fileId, width, transparent, hideControls } =
    element as unknown as FilmNode;
  const [settings, setSettings] = useState(false);
  const toolbar: NonNullable<
    React.ComponentProps<typeof FilmEmbed>['toolbar']
  > = ({ open, display, form }) => (
    <>
      {open && (
        <ToolbarButton label={m.action_open()} onClick={open} tooltipSide="top">
          <EditorIcon name="externalLink" />
        </ToolbarButton>
      )}
      {form && (
        <Popover modal={false} onOpenChange={setSettings} open={settings}>
          <PopoverTrigger asChild>
            <ToolbarButton
              active={settings}
              label={m.film_embed_settings()}
              tooltipSide="top"
            >
              <EditorIcon name="settings" />
            </ToolbarButton>
          </PopoverTrigger>
          <ToolbarPopoverContent
            align="end"
            className="w-62 p-3"
            collisionPadding={10}
            open={settings}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="font-semibold">{m.film_embed_settings()}</span>
              {(hideControls !== undefined || transparent !== undefined) && (
                <Button
                  className="h-7 px-2"
                  onClick={() =>
                    editor.tf.unsetNodes(['hideControls', 'transparent'], {
                      at: path,
                    })
                  }
                  size="sm"
                  variant="ghost-hover"
                >
                  {m.action_reset()}
                </Button>
              )}
            </div>
            <FilmSettings
              drawn={form === 'drawn'}
              inline
              onChange={(next) =>
                editor.tf.setNodes(
                  next.hideControls === display.hideControls
                    ? { transparent: next.transparent }
                    : { hideControls: next.hideControls },
                  { at: path }
                )
              }
              value={display}
            />
            <p className="t-meta mt-1 text-fg-muted">
              {m.film_note_embed_hint()}
            </p>
          </ToolbarPopoverContent>
        </Popover>
      )}
      {dialogs && (
        <ToolbarButton
          label={m.editor_film_replace()}
          onClick={() => dialogs.pickFilm(editor, { id })}
          tooltipSide="top"
        >
          <EditorIcon name="refresh" />
        </ToolbarButton>
      )}
      <ToolbarButton
        label={m.action_delete()}
        onClick={() => editor.tf.removeNodes({ at: path })}
        tooltipSide="top"
        variant="danger-light"
      >
        <EditorIcon name="trash" />
      </ToolbarButton>
    </>
  );
  return (
    <PlateElement {...props} className="relative my-4">
      <div
        contentEditable={false}
        onMouseDown={(event) => {
          if (
            readOnly ||
            (event.target as Element).closest(
              'input, button, [role=toolbar], [data-media-resize-handle]'
            )
          )
            return;
          editor.tf.select(editor.api.start(path));
        }}
      >
        <FilmEmbed
          fileId={fileId}
          hideControls={hideControls}
          key={fileId}
          onWidthChange={
            readOnly
              ? undefined
              : (next) => editor.tf.setNodes({ width: next }, { at: path })
          }
          toolbar={readOnly ? undefined : toolbar}
          transparent={transparent}
          width={width}
        />
      </div>
      <span className="absolute top-0 left-0">{props.children}</span>
    </PlateElement>
  );
}
