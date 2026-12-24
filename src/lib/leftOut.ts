import type { DroppedAsset } from '@/api/types';
import { userToast } from '@/components/ui/userToast';
import { m } from '@/i18n';
import { listText } from './listText';

/** Question numbers in order, as a list. */
const numberList = (numbers: number[]) =>
  listText([...numbers].sort((a, b) => a - b).map(String));

const inMb = (bytes: number) => Math.round(bytes / 1024 / 1024);

/** Why a question was left out: the limit its film (or else its picture or
 * clip) is over, and whether one is gone. */
interface Why {
  film: boolean;
  gone: boolean;
  mb: number;
}

function reason({ film, gone, mb }: Why, held: number[]) {
  const numbers = numberList(held);
  const one = held.length === 1;
  const goneText = one
    ? m.bank_question_film_gone({ numbers })
    : m.bank_questions_film_gone({ numbers });
  if (!mb) return [goneText];
  if (!film) {
    const text = one
      ? m.bank_question_file_large({ mb, numbers })
      : m.bank_questions_file_large({ mb, numbers });
    return gone ? [text, goneText] : [text];
  }
  if (gone)
    return [
      one
        ? m.bank_question_film_both({ mb, numbers })
        : m.bank_questions_film_both({ mb, numbers }),
    ];
  return [
    one
      ? m.bank_question_film_large({ mb, numbers })
      : m.bank_questions_film_large({ mb, numbers }),
  ];
}

/** The questions a copy left out whole, or would: by number, the one their
 * card shows (Epo 2026-12-23), with why, a line for each reason. */
export function questionsLeftOut(dropped: DroppedAsset[]) {
  const why = new Map<number, Why>();
  for (const { assetId, limitBytes, number } of dropped) {
    if (!number) continue;
    const held = why.get(number) ?? { film: false, gone: false, mb: 0 };
    if (!limitBytes) held.gone = true;
    else if (!held.film) {
      held.film = !assetId.startsWith('asset_');
      held.mb = inMb(limitBytes);
    }
    why.set(number, held);
  }
  if (why.size === 0) return null;
  // Over a limit first, then over and gone, then gone.
  const rank = ({ gone, mb }: Why) => (mb ? Number(gone) : 2);
  const groups = new Map<string, { numbers: number[]; why: Why }>();
  for (const [number, held] of why) {
    const key = `${rank(held)} ${held.film} ${held.mb}`;
    const group = groups.get(key) ?? { numbers: [], why: held };
    group.numbers.push(number);
    groups.set(key, group);
  }
  return {
    count: why.size,
    numbers: numberList([...why.keys()]),
    reasons: [...groups.values()]
      .sort((a, b) => rank(a.why) - rank(b.why))
      .flatMap((group) => reason(group.why, group.numbers)),
  };
}

/** What a copy or a paste says it left out (Epo 2026-12-23): the questions a
 * missing film or picture would have emptied, by number and why, then each
 * file over the caller's limit, by name, then the pasted films and pictures
 * that are gone. One gone from a question copied without it goes unsaid: the
 * source already shows it can't be shown. */
export function leftOutText(dropped: DroppedAsset[]): string | undefined {
  const questions = questionsLeftOut(dropped);
  const large = new Map<number, Map<string, string>>();
  const gone = new Set<string>();
  for (const { assetId, limitBytes, name, number, questionId } of dropped) {
    if (number) continue;
    if (!limitBytes) {
      if (!questionId) gone.add(assetId);
      continue;
    }
    const mb = inMb(limitBytes);
    large.set(mb, (large.get(mb) ?? new Map()).set(assetId, name ?? ''));
  }
  const said = [
    questions &&
      (questions.count === 1
        ? m.bank_question_left_out(questions)
        : m.bank_questions_left_out(questions)),
    ...(questions?.reasons ?? []),
    ...[...large].map(([mb, files]) => {
      const names = listText([...files.values()]);
      return files.size === 1
        ? m.copy_file_left_out({ mb, names })
        : m.copy_files_left_out({ mb, names });
    }),
    gone.size === 1 && m.paste_gone_left_out(),
    gone.size > 1 && m.paste_gone_left_out_many({ count: gone.size }),
  ].filter(Boolean);
  return said.length > 0 ? said.join(' ') : undefined;
}

/** Says what a copy left out, when it did. */
export function toastLeftOut(dropped: DroppedAsset[]) {
  const title = leftOutText(dropped);
  if (title) userToast({ title });
}
