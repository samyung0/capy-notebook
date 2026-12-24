import { Link, useNavigate, useParams } from '@tanstack/react-router';
import { useState } from 'react';
import { useExplore } from '@/api/hooks';
import {
  useDuplicateItemBank,
  useItemBank,
  useItemBankTags,
} from '@/api/itemBanks';
import type { ItemBank } from '@/api/types';
import { ErrorState } from '@/components/app/ErrorState';
import { PageHeader, PagePanel } from '@/components/app/layout';
import { Avatar } from '@/components/ui/Avatar';
import { Button } from '@/components/ui/Button';
import { Skeleton } from '@/components/ui/feedback';
import { Icon } from '@/components/ui/Icon';
import { IconButton } from '@/components/ui/IconButton';
import { UnderlineLink } from '@/components/ui/UnderlineLink';
import { userToast } from '@/components/ui/userToast';
import {
  exploreLink,
  exploreName,
  holds,
} from '@/features/explore/ExploreCard';
import { QuestionPreview } from '@/features/itemBanks/BankQuestionItems';
import { BankQuestions } from '@/features/itemBanks/BankQuestions';
import { BankMenu } from '@/features/itemBanks/BankRows';
import { BankShareDialog } from '@/features/itemBanks/BankShareDialog';
import {
  bankName,
  bankSharing,
  questionCount,
} from '@/features/itemBanks/bankText';
import { dayMonth } from '@/features/study/assignments/assignmentText';
import { m } from '@/i18n';
import { describeError, unexpectedErrorId } from '@/lib/errors';
import { features } from '@/lib/features';
import { toastLeftOut } from '@/lib/leftOut';

/** "58 questions · Shared with Biology 101" for its owner; "Ms Lee’s · You
 * can edit" for everyone else. */
function subtitle(bank: ItemBank) {
  return [
    questionCount(bank.count),
    ...(bank.role === 'owner'
      ? bankSharing(bank)
      : [
          m.bank_owners({ name: bank.owner.name }),
          bank.role === 'editor'
            ? m.bank_you_can_edit()
            : m.bank_you_can_view(),
        ]),
  ].join(' · ');
}

/** A public bank's line (board GalleryBank): its author, then "Question bank
 * · 186 questions · Updated 28 Nov". */
function PublicSubtitle({ bank }: { bank: ItemBank }) {
  return (
    // Inline, so a phone wraps the facts under the author.
    <>
      <Avatar
        aria-hidden
        className="mr-1.75 size-5.5 -translate-y-px align-middle text-[10px]"
        name={bank.owner.name}
        src={bank.owner.avatarUrl}
      />
      <span className="text-fg">{bank.owner.name}</span> ·{' '}
      {[
        m.explore_kind_bank(),
        questionCount(bank.count),
        m.bank_updated({ date: dayMonth(bank.updatedAt) }),
      ].join(' · ')}
    </>
  );
}

/** A public bank's About (board GalleryBank): its description, its tags as
 * Topics, each with how many questions hold it, then More from its author:
 * their other public banks (Explore's four newest, less this one). Beside the
 * questions from `lg`, above them below that. Empty parts leave out. */
function BankAbout({ bank }: { bank: ItemBank }) {
  const { data: tags = [] } = useItemBankTags(bank.id);
  // Explore's list, so only while Explore is on.
  const { data: more } = useExplore(
    { author: bank.owner.id, kind: 'bank', limit: 4 },
    features.explore
  );
  const others = (more?.pages[0]?.items ?? []).filter(
    (item) => item.id !== bank.id
  );
  if (!bank.description && tags.length === 0 && others.length === 0)
    return null;
  return (
    <aside className="page-px flex flex-col gap-6 pt-2 pb-4 lg:w-[326px] lg:shrink-0 lg:pt-3.5 lg:pl-0">
      {bank.description && (
        <section>
          <h2 className="t-subtitle">{m.bank_about()}</h2>
          <p className="mt-2 whitespace-pre-wrap text-fg-secondary">
            {bank.description}
          </p>
        </section>
      )}
      {tags.length > 0 && (
        <section>
          <h2 className="t-subtitle">{m.bank_topics()}</h2>
          <ul className="mt-1.5">
            {tags.map((tag) => (
              <li
                className="flex h-8 items-center gap-2 border-divider border-b"
                key={tag.name}
              >
                <Icon className="size-4 shrink-0" name="hashtag" />
                <span className="min-w-0 flex-1 truncate">{tag.name}</span>
                <span className="text-fg-muted">{tag.count}</span>
              </li>
            ))}
          </ul>
        </section>
      )}
      {others.length > 0 && (
        <section>
          <h2 className="t-subtitle">
            {m.bank_more_from({ name: bank.owner.name })}
          </h2>
          <ul className="mt-1.5 flex flex-col">
            {others.map((item) => (
              <li key={item.id}>
                <Link
                  {...exploreLink(item)}
                  className="-mx-1.5 flex items-center gap-3 rounded-card p-1.5 hover:bg-item-hover"
                >
                  <QuestionPreview
                    className="aspect-[16/10] w-24 [--frame:240px]"
                    question={item.question}
                    stacked
                  />
                  <span className="min-w-0">
                    <span className="line-clamp-2 font-semibold">
                      {exploreName(item)}
                    </span>
                    <span className="t-meta mt-0.5 block text-fg-muted">
                      {holds(item)}
                    </span>
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        </section>
      )}
    </aside>
  );
}

/** A public bank's Share for a visitor: its page's link, which every
 * signed-in account opens while the bank is public. */
async function copyBankLink(bank: ItemBank) {
  const link = `${window.location.origin}/question-banks/${encodeURIComponent(bank.id)}`;
  try {
    await navigator.clipboard.writeText(link);
    userToast({ title: m.chrome_toast_link_copied(), variant: 'success' });
  } catch {
    userToast({
      description: link,
      title: m.share_copy_failed(),
      variant: 'warning',
    });
  }
}

/**
 * One bank (Epo 2026-12-03, board Main): back to Question banks, its name,
 * count and who it reaches, its description, then its questions. Its owner
 * shares it from here; anyone else may duplicate it into a bank of their own.
 * One reached only because it is public (`publicOnly`, board GalleryBank)
 * leads back to Explore, names its author, offers Share and shows its About
 * beside the questions.
 */
export default function ItemBankPage() {
  const { bankId } = useParams({ from: '/auth-shell/question-banks/$bankId' });
  const navigate = useNavigate();
  const { data: bank, error, isError, refetch } = useItemBank(bankId);
  const { isPending: duplicating, mutate: duplicate } = useDuplicateItemBank();
  const [sharing, setSharing] = useState(false);
  const back = (
    <UnderlineLink
      asChild
      className="self-start text-fg"
      iconLeft="navigationBack"
      noArrow
    >
      {bank?.publicOnly && features.explore ? (
        <Link to="/explore">{m.nav_explore()}</Link>
      ) : (
        <Link to="/question-banks">{m.nav_question_banks()}</Link>
      )}
    </UnderlineLink>
  );

  if (!bank) {
    return (
      <PagePanel
        header={
          <PageHeader
            title={
              <div className="flex flex-col gap-2">
                {back}
                {isError ? null : <Skeleton className="h-8 w-64" />}
              </div>
            }
          />
        }
      >
        {isError && (
          <ErrorState
            className="h-auto py-20"
            description={describeError(error).description}
            errorId={unexpectedErrorId(error)}
            onRetry={() => void refetch()}
            title={m.bank_load_failed()}
            variant="panel"
          />
        )}
      </PagePanel>
    );
  }

  const title = (
    <div className="flex flex-col gap-2">
      {back}
      <h1 className="t-page-title wrap-break-word">{bankName(bank)}</h1>
    </div>
  );

  if (bank.publicOnly)
    return (
      <PagePanel
        header={
          <PageHeader
            actions={
              <Button
                iconLeft="link"
                onClick={() => void copyBankLink(bank)}
                variant="outline"
              >
                {m.action_share()}
              </Button>
            }
            className="justify-between"
            subtitle={<PublicSubtitle bank={bank} />}
            title={title}
          />
        }
      >
        <div className="flex flex-col lg:flex-row-reverse">
          <BankAbout bank={bank} />
          <div className="min-w-0 flex-1">
            <BankQuestions bank={bank} key={bank.id} />
          </div>
        </div>
      </PagePanel>
    );

  return (
    <PagePanel
      header={
        <>
          <PageHeader
            actions={
              bank.role === 'owner' ? (
                // Share, then the menu with bank settings.
                <div className="flex items-center gap-2">
                  <Button
                    iconLeft="link"
                    onClick={() => setSharing(true)}
                    variant="outline"
                  >
                    {m.action_share()}
                  </Button>
                  <BankMenu
                    bank={bank}
                    onDeleted={() => void navigate({ to: '/question-banks' })}
                    onDuplicated={(copy) =>
                      void navigate({
                        params: { bankId: copy.id },
                        to: '/question-banks/$bankId',
                      })
                    }
                    share={false}
                    trigger={
                      <IconButton
                        className="size-(--control-h) p-0"
                        icon="moreVertical"
                        label={m.a11y_open_menu()}
                        variant="outline"
                      />
                    }
                  />
                </div>
              ) : (
                <Button
                  disabled={duplicating}
                  iconLeft="copy"
                  onClick={() =>
                    duplicate(bank.id, {
                      onSuccess: (copy) => {
                        toastLeftOut(copy.droppedAssets);
                        void navigate({
                          params: { bankId: copy.id },
                          to: '/question-banks/$bankId',
                        });
                      },
                    })
                  }
                  variant="outline"
                >
                  {m.bank_duplicate()}
                </Button>
              )
            }
            className="justify-between"
            subtitle={subtitle(bank)}
            title={title}
          />
          {bank.description && (
            <p className="page-px mt-2 max-w-[80ch] whitespace-pre-wrap text-fg-secondary">
              {bank.description}
            </p>
          )}
        </>
      }
    >
      {/* Keyed by bank, so moving to a copy starts its filters afresh. */}
      <BankQuestions bank={bank} key={bank.id} />
      <BankShareDialog
        bank={bank}
        onClose={() => setSharing(false)}
        open={sharing}
      />
    </PagePanel>
  );
}
