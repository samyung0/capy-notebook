import { isIconName } from '@/components/ui/Icon';
import {
  isOptional,
  isText,
  MAX_ENTRIES,
  type OfficeHeaderAction,
  type OfficeMenu,
  type OfficeMenuEntry,
  type OfficeRibbon,
} from './officeMenus';
import {
  isCount,
  isFiniteNumber,
  isOfficeCursor,
  isOfficePosition,
  isOfficeZoom,
  isRevision,
  MAX_PICTURE_LINK,
  OFFICE_NOTICES,
  OFFICE_PROTOCOL_VERSION,
  type OfficeAnalysis,
  type OfficeRect,
  type OfficeRenderedPage,
  type OfficeRuntimeMessage,
} from './officeProtocol';

// What the host accepts from the Office frame. The frame never imports this
// module: its menus' icons are checked against the app's icon set, which
// would otherwise download with the frame's boot (bench/app-load,
// 2026-12-07).

const MAX_MENUS = 12;

/** Beyond this a submenu is not a menu at all, and the message is refused. */
const MAX_SUBMENU_ENTRIES = 2000;

const MAX_DEPTH = 3;

function isOptionalIcon(value: unknown): boolean {
  return (
    value === undefined || (typeof value === 'string' && isIconName(value))
  );
}

function isEntries(
  value: unknown,
  depth: number,
  limit = MAX_ENTRIES
): value is OfficeMenuEntry[] {
  return (
    Array.isArray(value) &&
    value.length <= limit &&
    value.every((entry) => isEntry(entry, depth))
  );
}

function isEntry(value: unknown, depth: number): value is OfficeMenuEntry {
  if (!value || typeof value !== 'object') return false;
  const entry = value as Record<string, unknown>;
  if (entry.kind === 'separator') return true;
  if (!isText(entry.id)) return false;
  if (entry.kind === 'item')
    return (
      isText(entry.label) &&
      isOptional(entry.shortcut, 'string') &&
      isOptional(entry.checked, 'boolean') &&
      isOptional(entry.radio, 'boolean') &&
      isOptional(entry.disabled, 'boolean') &&
      isOptionalIcon(entry.icon) &&
      (entry.pick === undefined || entry.pick === 'image') &&
      isOptional(entry.fullscreen, 'boolean') &&
      (entry.popup === undefined || entry.popup === 'presenter')
    );
  if (entry.kind === 'submenu')
    return (
      depth < MAX_DEPTH &&
      isText(entry.label) &&
      isOptionalIcon(entry.icon) &&
      isOptional(entry.disabled, 'boolean') &&
      isEntries(entry.items, depth + 1, MAX_SUBMENU_ENTRIES)
    );
  if (entry.kind === 'grid') return true;
  return false;
}

export function isOfficeMenus(value: unknown): value is OfficeMenu[] {
  return (
    Array.isArray(value) &&
    value.length <= MAX_MENUS &&
    value.every((menu) => {
      if (!menu || typeof menu !== 'object') return false;
      const candidate = menu as Record<string, unknown>;
      return (
        isText(candidate.id) &&
        isText(candidate.label) &&
        isEntries(candidate.items, 1)
      );
    })
  );
}

/** What the frame may put on the tab line, which is Capy's page. */
const MAX_TAB_LABEL = 40;

const TAB_ID = /^[a-z]{1,16}$/;

function isTabLabel(value: unknown) {
  return isText(value) && value.length <= MAX_TAB_LABEL;
}

/** Only the editors' own history commands: never one of Capy's (`capy.download`). */
function isTabLineItem(value: unknown, ids: readonly string[]) {
  if (!(isEntry(value, 1) && (value as { kind: string }).kind === 'item'))
    return false;
  const item = value as { id: string; label: string };
  return ids.includes(item.id) && isTabLabel(item.label);
}

export function isOfficeRibbon(value: unknown): value is OfficeRibbon {
  if (!value || typeof value !== 'object') return false;
  const ribbon = value as Record<string, unknown>;
  if (
    !(
      typeof ribbon.collapsed === 'boolean' &&
      isTabLineItem(ribbon.undo, ['undo', 'edit.undo']) &&
      isTabLineItem(ribbon.redo, ['redo', 'edit.redo']) &&
      Array.isArray(ribbon.tabs) &&
      ribbon.tabs.length <= MAX_MENUS &&
      ribbon.tabs.every(
        (tab) =>
          typeof tab?.id === 'string' &&
          TAB_ID.test(tab.id) &&
          isTabLabel(tab?.label)
      )
    )
  )
    return false;
  return (
    ribbon.tab === null ||
    (ribbon.tabs as { id: string }[]).some((tab) => tab.id === ribbon.tab)
  );
}

export function isOfficeHeaderActions(
  value: unknown
): value is OfficeHeaderAction[] {
  return (
    Array.isArray(value) &&
    value.length <= 4 &&
    value.every((action) => {
      if (!action || typeof action !== 'object') return false;
      const candidate = action as Record<string, unknown>;
      return (
        isText(candidate.id) &&
        isText(candidate.label) &&
        typeof candidate.icon === 'string' &&
        isIconName(candidate.icon) &&
        isOptional(candidate.fullscreen, 'boolean') &&
        (candidate.items === undefined || isEntries(candidate.items, 2))
      );
    })
  );
}

export function isOfficeRuntimeMessage(
  value: unknown
): value is OfficeRuntimeMessage {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as {
    revision?: unknown;
    type?: unknown;
    version?: unknown;
  };
  const raw = value as Record<string, unknown>;
  if (
    raw.version === OFFICE_PROTOCOL_VERSION &&
    (raw.type === 'initialized' || raw.type === 'activity')
  )
    return true;
  if (raw.version === OFFICE_PROTOCOL_VERSION && isCount(raw.revision)) {
    if (raw.type === 'checkpoint') return true;
    if (raw.type === 'keep') return raw.pages instanceof ArrayBuffer;
    if (raw.type === 'drop-kept') return true;
    if (raw.type === 'cursor')
      return raw.cursor === null || isOfficeCursor(raw.cursor);
    if (raw.type === 'menus')
      return (
        isOfficeMenus(raw.menus) &&
        isOfficeHeaderActions(raw.actions) &&
        (raw.ribbon === undefined || isOfficeRibbon(raw.ribbon))
      );
    if (raw.type === 'banner-action')
      return raw.action === 'close' || isCount(raw.action);
    if (raw.type === 'ribbon-focus') return true;
    if (raw.type === 'rendered')
      return (
        typeof raw.id === 'string' &&
        typeof raw.truncated === 'boolean' &&
        Array.isArray(raw.pages) &&
        raw.pages.every(isRenderedPage)
      );
    if (raw.type === 'render-failed') return typeof raw.id === 'string';
    if (raw.type === 'notice')
      return (OFFICE_NOTICES as readonly unknown[]).includes(raw.notice);
    if (raw.type === 'font-failed')
      return typeof raw.family === 'string' && typeof raw.message === 'string';
    if (raw.type === 'zoom') return isOfficeZoom(raw.zoom);
    if (raw.type === 'presenting') return typeof raw.presenting === 'boolean';
    if (raw.type === 'bottom-inset') return isFiniteNumber(raw.inset);
    if (raw.type === 'open-presenter') return typeof raw.id === 'string';
    if (raw.type === 'linked-picture')
      return (
        typeof raw.url === 'string' &&
        raw.url.length <= MAX_PICTURE_LINK &&
        isOfficeRect(raw.rect)
      );
    if (
      raw.type === 'linked-picture-close' ||
      raw.type === 'request-fullscreen'
    )
      return true;
    if (raw.type === 'position')
      return (
        typeof raw.id === 'string' &&
        (raw.position === null || isOfficePosition(raw.position))
      );
    if (raw.type === 'exported')
      return typeof raw.id === 'string' && raw.bytes instanceof ArrayBuffer;
    if (
      raw.type === 'update' ||
      raw.type === 'collaboration-ready' ||
      raw.type === 'flushed'
    )
      return (
        isCount(raw.epoch) &&
        raw.bytes instanceof ArrayBuffer &&
        (raw.type !== 'flushed' || typeof raw.id === 'string') &&
        (raw.type !== 'update' || typeof raw.capture === 'boolean')
      );
  }
  return (
    candidate.version === OFFICE_PROTOCOL_VERSION &&
    typeof candidate.revision === 'number' &&
    isRevision(candidate.revision) &&
    ((candidate.type === 'ready' &&
      isOfficeAnalysis((candidate as { analysis?: unknown }).analysis) &&
      isReadyTimings((candidate as { timings?: unknown }).timings)) ||
      (candidate.type === 'painted' &&
        isOfficeAnalysis((candidate as { analysis?: unknown }).analysis) &&
        (candidate as { timings?: unknown }).timings !== undefined &&
        isReadyTimings((candidate as { timings?: unknown }).timings)) ||
      (candidate.type === 'mode' &&
        ['edit', 'view'].includes(
          String((candidate as { mode?: unknown }).mode)
        )) ||
      (candidate.type === 'dirty' &&
        typeof (candidate as { dirty?: unknown }).dirty === 'boolean') ||
      (candidate.type === 'save' &&
        (candidate as { bytes?: unknown }).bytes instanceof ArrayBuffer) ||
      (candidate.type === 'error' &&
        typeof (candidate as { message?: unknown }).message === 'string'))
  );
}

function isOfficeRect(value: unknown): value is OfficeRect {
  if (!value || typeof value !== 'object') return false;
  const rect = value as Record<string, unknown>;
  return (
    Number.isFinite(rect.x) &&
    Number.isFinite(rect.y) &&
    isFiniteNumber(rect.width) &&
    isFiniteNumber(rect.height) &&
    rect.width > 0 &&
    rect.height > 0
  );
}

function isRenderedPage(value: unknown): value is OfficeRenderedPage {
  if (!value || typeof value !== 'object') return false;
  const page = value as Record<string, unknown>;
  return (
    page.bytes instanceof ArrayBuffer &&
    isFiniteNumber(page.width) &&
    isFiniteNumber(page.height)
  );
}

function isReadyTimings(value: unknown): boolean {
  if (value === undefined) return true;
  if (!value || typeof value !== 'object') return false;
  const timings = value as Record<string, unknown>;
  return isFiniteNumber(timings.loadMs) && isFiniteNumber(timings.paintMs);
}

function isOfficeAnalysis(value: unknown): value is OfficeAnalysis {
  if (!value || typeof value !== 'object') return false;
  const analysis = value as Record<string, unknown>;
  if (analysis.format === 'docx') {
    return isCount(analysis.pageCount);
  }
  if (analysis.format === 'xlsx') {
    return (
      isCount(analysis.sheetCount) &&
      Array.isArray(analysis.sheetNames) &&
      analysis.sheetNames.every((name) => typeof name === 'string') &&
      isFiniteNumber(analysis.contentWidth) &&
      isFiniteNumber(analysis.contentHeight)
    );
  }
  if (analysis.format === 'pptx') {
    return (
      isCount(analysis.slideCount) &&
      isFiniteNumber(analysis.widthEmu) &&
      isFiniteNumber(analysis.heightEmu) &&
      isCount(analysis.textCharacterCount)
    );
  }
  return false;
}
