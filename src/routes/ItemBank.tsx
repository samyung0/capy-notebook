import { Link, useNavigate, useParams } from '@tanstack/react-router';
import { useState } from 'react';
import { useDuplicateItemBank, useItemBank } from '@/api/itemBanks';
import type { ItemBank } from '@/api/types';
import { ErrorState } from '@/components/app/ErrorState';
import { PageHeader, PagePanel } from '@/components/app/layout';
import { Button } from '@/components/ui/Button';
import { Skeleton } from '@/components/ui/feedback';
import { UnderlineLink } from '@/components/ui/UnderlineLink';
import { BankQuestions } from '@/features/itemBanks/BankQuestions';
import { BankShareDialog } from '@/features/itemBanks/BankShareDialog';
import {
  bankName,
  bankSharing,
  questionCount,
} from '@/features/itemBanks/bankText';
import { m } from '@/i18n';
import { describeError, unexpectedErrorId } from '@/lib/errors';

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

/**
 * One bank (Epo 2026-12-03, board Main): back to Question banks, its name,
 * count and who it reaches, its description, then its questions. Its owner
 * shares it from here; anyone else may duplicate it into a bank of their own.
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
      <Link to="/question-banks">{m.nav_question_banks()}</Link>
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

  return (
    <PagePanel
      header={
        <>
          <PageHeader
            actions={
              bank.role === 'owner' ? (
                <Button
                  iconLeft="link"
                  onClick={() => setSharing(true)}
                  variant="outline"
                >
                  {m.action_share()}
                </Button>
              ) : (
                <Button
                  disabled={duplicating}
                  iconLeft="copy"
                  onClick={() =>
                    duplicate(bank.id, {
                      onSuccess: (copy) =>
                        void navigate({
                          params: { bankId: copy.id },
                          to: '/question-banks/$bankId',
                        }),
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
            title={
              <div className="flex flex-col gap-2">
                {back}
                <h1 className="t-page-title wrap-break-word">
                  {bankName(bank)}
                </h1>
              </div>
            }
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
