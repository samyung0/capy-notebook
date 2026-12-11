import * as limits from '@/api/limits.generated';
import { m } from '@/i18n';
import { sameJson } from '@/lib/sameJson';
import type { FigureBinding } from './figureBinding';
import { graphFull } from './graph';
import type { GraphElement } from './types';
import { graphElementSchema } from './validation';

export type Frames = {
  cancel: (frame: number) => void;
  request: (run: () => void) => number;
};

const animationFrames: Frames = {
  cancel: (frame) => cancelAnimationFrame(frame),
  request: (run) => requestAnimationFrame(run),
};

/**
 * A graph editor's rows written to its figure (Epo 2026-11-16, live figures).
 * A row typed into, restyled, dragged or left unable to draw is `touch`ed:
 * until its element is in the figure it is `typing`, and a co-editor's change
 * to that element leaves the row as typed. On the next frame each touched
 * row's element is written, once however fast it was typed and only when it
 * differs from the figure's; a new one goes last (moving it in among a
 * co-editor's adds would re-key their entries over a third person's edit). A
 * row that gives no element (it does not parse, or names a point that is not
 * there) stays typing and unwritten until it does; one the graph check
 * refuses too, named to `onRefused`. New rows' elements wait the same way,
 * together and named with the cap, while they would take the figure past the
 * cap: a co-editor may have filled the places since they were started (as a
 * chart's `appended`, Epo 2026-11-22), and a tool's step (a segment and its
 * new points) is never half written. Every existing row edits, however many the
 * figure holds: every reader keeps up to twice the cap. While a row waits so,
 * each co-editor's change to the figure writes again, so it goes in once a
 * delete makes room. `dispose` ends all of it as the editor
 * closes: nothing waiting is written after.
 */
export function graphWriter(
  binding: FigureBinding,
  /** The rows now: their keys in order and the elements the drawable ones give. */
  local: () => { elements: readonly GraphElement[]; keys: readonly string[] },
  onRefused: (refused: ReadonlyMap<string, string>) => void,
  frames: Frames = animationFrames
) {
  const typing = new Set<string>();
  const refused = new Map<string, string>();
  let frame = 0;
  /** Whether what waits for the frame joins the step before: only while
   * every touch since the last write asked to (a run of arrow presses). */
  let joining: boolean | null = null;
  let closed = false;
  /** While `flush` writes: its own writes make no room, so the watch skips them. */
  let writing = false;
  /** The refusals as `onRefused` last heard them. */
  let told: ReadonlyMap<string, string> = new Map();
  const tell = () => {
    if (
      told.size === refused.size &&
      [...refused].every(([key, issue]) => told.get(key) === issue)
    )
      return;
    told = new Map(refused);
    onRefused(told);
  };
  /** Watches the figure while a row waits for room. */
  let unwatch: (() => void) | null = null;
  const watch = () => {
    if (closed) return;
    const waiting = refused.size > 0;
    if (waiting && !unwatch)
      unwatch = binding.subscribe(() => {
        if (!(closed || writing)) frame ||= frames.request(flush);
      });
    else if (!waiting && unwatch) {
      unwatch();
      unwatch = null;
    }
  };
  const flush = () => {
    frames.cancel(frame);
    frame = 0;
    const join = joining ?? false;
    joining = null;
    const figure = binding.read();
    if (figure?.block.type !== 'graph' || !typing.size) return;
    const held = new Map(
      figure.block.elements.map((element) => [element.id, element])
    );
    const { elements, keys } = local();
    const drawn = new Map(elements.map((element) => [element.id, element]));
    const writes: GraphElement[] = [];
    for (const key of keys) {
      const element = drawn.get(key);
      if (!element) continue;
      const there = held.get(key);
      if (!typing.has(key) || (there && sameJson(there, element))) {
        typing.delete(key);
        refused.delete(key);
        continue;
      }
      const check = graphElementSchema.safeParse(element);
      if (check.success) writes.push(element);
      else refused.set(element.id, check.error.issues[0].message);
    }
    const added = writes.filter((element) => !held.has(element.id)).length;
    const full = added > 0 && graphFull(held.size + added - 1);
    writing = true;
    try {
      for (const element of writes) {
        if (full && !held.has(element.id)) {
          refused.set(
            element.id,
            m.question_ui_graph_elements_max({
              max: limits.QUESTION_GRAPH_ELEMENTS_MAX,
            })
          );
          continue;
        }
        refused.delete(element.id);
        typing.delete(element.id);
        binding.setElement(element, join);
      }
    } finally {
      writing = false;
    }
    tell();
    watch();
  };
  return {
    /** Ends the watching and any frame queued (the editor closed). */
    dispose() {
      closed = true;
      frames.cancel(frame);
      frame = 0;
      unwatch?.();
      unwatch = null;
    },
    /** Writes what is waiting now (the dialog is closing). */
    flush,
    /** Removes a row's element at once. */
    remove(key: string) {
      typing.delete(key);
      refused.delete(key);
      tell();
      watch();
      binding.deleteElement(key);
    },
    /** Rows changed here: written on the next frame, joining the step
     * before with `join`. */
    touch(keys: Iterable<string>, join = false) {
      for (const key of keys) typing.add(key);
      joining = (joining ?? true) && join;
      frame ||= frames.request(flush);
    },
    /** Whether a row holds what the figure does not have yet. */
    typing: (key: string) => typing.has(key),
  };
}

export type GraphWriter = ReturnType<typeof graphWriter>;
