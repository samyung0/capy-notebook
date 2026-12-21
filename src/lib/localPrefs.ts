import { useState } from 'react';

/**
 * Display preferences one viewer keeps in this browser: list or grid views,
 * list sorts, the workspace's side panels, which topics are open. localStorage rather than
 * IndexedDB because the first render reads them synchronously, so nothing
 * flashes from the default. Values are JSON. Storage can be blocked (private
 * windows); reads then give the fallback and writes are dropped.
 *
 * Every key lives here so the stored set stays in one place.
 */
export const PREF_KEYS = {
  /** An assignment's Files: grid or list (AssignmentFiles.tsx). */
  assignmentFilesView: 'capy.assignmentFiles.view',
  /** A bank's questions: grid or list (BankQuestions.tsx). */
  bankQuestionsView: 'capy.bankQuestions.view',
  /** Each canvas's last view on this device, with the account it belongs to
   * (canvasViews.ts). */
  canvasViews: 'capy.canvas.views',
  codingCasesView: 'capy.codingCases.view',
  /** Agent's panel shows a chat rather than the history: kept while it is on
   * screen, so coming back to the workspace finds it (Epo 2026-10-27, T19),
   * and gone when Agent moves off it. */
  filesView: 'capy.files.view',
  filmPickerView: 'capy.filmPicker.view',
  /** The flashcard run this browser continues: its attempt and each card's
   * ratings (flashcardRun.ts), per signed-in user on the app page (another
   * account on the same browser starts its own) and apart on share pages. */
  flashcardRun: (owner: string, setId: string) =>
    `capy.flashcardRun.${owner}.${setId}`,
  /** The Get started list, written only by the browser that ran onboarding
   * (gettingStarted.ts). */
  gettingStarted: 'capy.gettingStarted',
  /** The Hidden chip's first-run callout was closed (HiddenChip.tsx; no key:
   * the first hidden quiz opened here shows it). */
  hiddenQuizTip: 'capy.tips.hiddenQuiz',
  /** The anonymous id KLIPY's GIF search asks per user, for this browser (boardKlipy.ts). */
  klipyCustomer: 'capy.klipy.customer',
  /** Progress maps whose finish animation has played: `topic:<id>:<count>`, `workspace:<id>:<count>`. */
  mapFinishPlayed: 'capy.map.finishPlayed',
  /** A note's toolbar is shown in Edit (Q461; no key: hidden). */
  noteToolbar: 'capy.note.toolbar',
  /** The Office ribbon is collapsed on this device (Q674; no key: expanded). */
  officeRibbonCollapsed: 'capy.office.ribbonCollapsed',
  /** The conversation a mounted chat panel shows, per workspace or for the
   * account chat (null), so a reload or a reopened tab comes back to it (Epo
   * 2026-10-27, T19). */
  openChat: (workspaceId: string | null) =>
    `capy.chat.open.${workspaceId ?? 'account'}`,
  /** The file or material last open on a workspace's Files page, which the
   * rail's Files opens again (Epo 2026-11-20); gone once Files shows none. */
  openItem: (workspaceId: string) => `capy.workspace.openItem.${workspaceId}`,
  openTopics: (workspaceId: string) =>
    `capy.workspace.openTopics.${workspaceId}`,
  /** The Only you chip's first-run callout was closed (HiddenChip.tsx; no
   * key: a member's first own practice quiz shows it). */
  ownPracticeTip: 'capy.tips.ownPractice',
  /** The quiz attempt this browser continues, by its id: the account's
   * (`account`) or, signed out on a shared quiz, this browser's (`local`). */
  quizAttempt: (owner: 'account' | 'local', quizId: string) =>
    `capy.quizAttempt.${owner}.${quizId}`,
  /** The Make a quiz runs the upload panel follows, by id (quizRuns.ts), with the account
   * they belong to. */
  quizRuns: 'capy.quiz.runs',
  /** Signed-in calculated questions keep their example until Study again. */
  quizVariant: (id: string) => `capy.quizVariant.${id}`,
  /** Make a quiz files still reading: their ids and names (quizWaitStore.ts), with the
   * account they belong to. */
  quizWaits: 'capy.quiz.waits',
  /** When each workspace, file and material open was last sent (sentOpens.ts). */
  sentOpens: 'capy.opens.sent',
  sort: (list: SortedList) => `capy.sort.${list}`,
  tableWidths: (table: string) => `capy.tableWidths.${table}`,
} as const;

/** The lists whose sort menu pick is remembered. */
export type SortedList = 'workspaces' | 'files' | 'history';

export function readPref<T>(
  key: string,
  fallback: T,
  isValid: (value: unknown) => value is T
): T {
  try {
    const raw = localStorage.getItem(key);
    if (raw === null) return fallback;
    const value: unknown = JSON.parse(raw);
    return isValid(value) ? value : fallback;
  } catch {
    return fallback;
  }
}

/** A preference stored under `key`; a new key (another workspace) re-reads. */
export function useLocalPref<T>(
  key: string,
  fallback: T,
  isValid: (value: unknown) => value is T
): [T, (next: T) => void] {
  const [state, setState] = useState(() => ({
    key,
    value: readPref(key, fallback, isValid),
  }));
  let { value } = state;
  if (state.key !== key) {
    value = readPref(key, fallback, isValid);
    setState({ key, value });
  }
  function change(next: T) {
    setState({ key, value: next });
    writePref(key, next);
  }
  return [value, change];
}

export function writePref(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // per-viewer convenience only
  }
}

export function removePref(key: string): void {
  try {
    localStorage.removeItem(key);
  } catch {
    // per-viewer convenience only
  }
}

export const isBoolean = (value: unknown): value is boolean =>
  typeof value === 'boolean';

export const isString = (value: unknown): value is string =>
  typeof value === 'string';
