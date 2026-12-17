import type { MemberProgress, MembersTopic, SummaryTopic } from '@/api/types';
import { m } from '@/i18n';

export type MembersSort =
  | 'name'
  | 'assignments'
  | 'practice'
  | 'mastery'
  | `topic:${string}`;
/** Study's marks for a class's staff: every member, or members × topics. */
export type MembersTab = 'overview' | 'topics' | 'details';
type Label = SummaryTopic['label'];

/** A topic's name, Other files for the group without one. */
export const topicName = (t: { group: string; name?: string }) =>
  t.group === 'others' ? m.topic_other_files() : (t.name ?? '');

const key = (t: { group: string; topicId?: string }) => t.topicId ?? t.group;

export const topicKey = key;
export const proficient = (member: MemberProgress) =>
  member.topics.filter(
    (t) => t.label === 'proficient' || t.label === 'mastered'
  ).length;

export const levels: Label[] = [
  'not_started',
  'attempted',
  'needs_practice',
  'familiar',
  'proficient',
  'mastered',
];

export function classTopics(members: MemberProgress[], topics: MembersTopic[]) {
  const standings = members.map(
    (member) => new Map(member.topics.map((t) => [key(t), t]))
  );
  return topics.map((topic) => {
    const counts = {
      attempted: 0,
      familiar: 0,
      mastered: 0,
      needs_practice: 0,
      not_started: 0,
      proficient: 0,
    };
    const byMember = new Map<string, SummaryTopic>();
    members.forEach((member, i) => {
      const t = standings[i].get(key(topic));
      if (t) byMember.set(member.userId, t);
      counts[t?.label ?? 'not_started']++;
    });
    return { byMember, counts, topic };
  });
}
export type ClassTopic = ReturnType<typeof classTopics>[number];

/** Weakest to strongest; Attempted (too few answers to label) sits between. */
const LABEL_RANK: Record<Label, number> = {
  attempted: 2,
  familiar: 3,
  mastered: 5,
  needs_practice: 1,
  not_started: 0,
  proficient: 4,
};

/** A column's value for a member; none sorts last either way. */
function columnValue(member: MemberProgress, sort: MembersSort) {
  if (sort === 'assignments') return member.overall;
  if (sort === 'practice') return member.practiceWeek;
  if (sort === 'mastery') return proficient(member);
  if (sort.startsWith('topic:')) {
    const standing = member.topics.find(
      (t) => key(t) === sort.slice('topic:'.length)
    );
    return standing
      ? LABEL_RANK[standing.label] +
          (standing.asked ? standing.right / standing.asked / 10 : 0)
      : undefined;
  }
}

/** Name is the server's order, A to Z; the rest by their value, ties keeping
 * that order. `ascending` false reverses. */
export function sortMembers(
  members: MemberProgress[],
  sort: MembersSort,
  ascending: boolean
) {
  if (sort === 'name') return ascending ? [...members] : [...members].reverse();
  return [...members].sort((x, y) => {
    const a = columnValue(x, sort);
    const b = columnValue(y, sort);
    if (a === undefined || b === undefined)
      return a === b ? 0 : a === undefined ? 1 : -1;
    return ascending ? a - b : b - a;
  });
}
