import type { LearningSession, LearningWorkspace } from '@/api/types';
import { defaultCover } from '@/lib/coverArt';

export type Book = LearningSession & { workspaceId: string };
export type ShelfDay = { date: Date; books: Book[] };

// Local calendar dates keep today and the previous six days across DST changes.
export function studyWeek(
  workspaces: LearningWorkspace[],
  today: Date
): ShelfDay[] {
  const days: ShelfDay[] = Array.from({ length: 7 }, (_, i) => ({
    books: [],
    date: new Date(
      today.getFullYear(),
      today.getMonth(),
      today.getDate() - 6 + i
    ),
  }));
  const byDate = new Map(days.map((d) => [d.date.toDateString(), d.books]));
  for (const ws of workspaces) {
    for (const session of ws.recentSessions ?? []) {
      byDate
        .get(new Date(session.at).toDateString())
        ?.push({ ...session, workspaceId: ws.workspaceId });
    }
  }
  for (const day of days)
    day.books.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  return days;
}

export type BookStyle = { color: string; spine: number };

// Keep the hue of workspace covers, including an uploaded image's average.
// Nearby hues get different bindings, independent of list sorting and filters.
export function bookStyles(workspaces: LearningWorkspace[]) {
  const styles = new Map<string, BookStyle>();
  const counts = new Map<number, number>();
  for (const ws of [...workspaces].sort((a, b) =>
    a.workspaceId.localeCompare(b.workspaceId)
  )) {
    const hex = ws.coverColor ?? defaultCover(ws.workspaceId).color;
    const rgb = Number.parseInt(hex.slice(1), 16);
    const r = rgb >> 16,
      g = (rgb >> 8) & 255,
      b = rgb & 255;
    const hue = Math.atan2(Math.sqrt(3) * (g - b), 2 * r - g - b);
    const group =
      Math.max(r, g, b) - Math.min(r, g, b) < 22
        ? -1
        : (Math.round((hue * 6) / Math.PI) + 12) % 12;
    const index = counts.get(group) ?? 0;
    counts.set(group, index + 1);
    styles.set(ws.workspaceId, {
      color: `oklch(from ${hex} ${[0.72, 0.68, 0.76][index % 3]} clamp(0.055, c, 0.135) calc(h + ${[0, 33, -34][index % 3]}))`,
      spine: index % 3,
    });
  }
  return styles;
}
