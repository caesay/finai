import type { Decision, DecisionStatus, DecisionTransaction, ReviewStatus } from '@finai/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Link } from 'react-router-dom';

import { listAccounts } from '../api/finance.js';
import { approveDecisions, listDecisions, startReview, undoDecision } from '../api/review.js';
import { useChatController } from '../chat/ChatContext.js';
import { PageHeader } from '../components/Shell.js';
import { LoadingLine, Spinner } from '../components/Spinner.js';
import { formatDate, formatDateTime, formatMoney } from '../lib/money.js';
import { refreshAll } from '../lib/refresh.js';
import { useReviewStatus } from '../lib/review.js';
import { describeLimits } from '../lib/rules.js';
import { dateRange } from './ReviewRunsPage.js';

const PAGE_SIZE = 50;

/** From here up, going through decisions one by one is rarely worth it. */
const CONFIDENT = 90;

/** Below this the assistant was guessing. */
const UNSURE = 70;

const VIEWS: { status: DecisionStatus; label: string; empty: string }[] = [
  { status: 'open', label: 'Waiting for you', empty: 'Nothing is waiting for you.' },
  { status: 'approved', label: 'Approved', empty: 'Nothing approved yet.' },
  { status: 'undone', label: 'Undone', empty: 'Nothing undone.' },
  { status: 'superseded', label: 'Replaced', empty: 'Nothing has been replaced.' },
];

/**
 * What the assistant did by itself while reviewing imports, least confident
 * first. All of it has already taken effect: approving only takes it off the
 * list, and undoing puts things back.
 */
export function DecisionsPage() {
  const [status, setStatus] = useState<DecisionStatus>('open');
  const [page, setPage] = useState(1);

  const queryClient = useQueryClient();
  const chat = useChatController();
  const review = useReviewStatus();
  const decisions = useQuery({
    queryKey: ['decisions', { status, page }],
    queryFn: () => listDecisions({ status, page, pageSize: PAGE_SIZE }),
  });

  const accounts = useQuery({ queryKey: ['accounts'], queryFn: listAccounts });
  const accountName = (id: string | null): string | null => {
    const account = accounts.data?.find((item) => item.id === id);
    return account ? `${account.bank} — ${account.name}` : null;
  };

  const refresh = () => refreshAll(queryClient);
  const approve = useMutation({ mutationFn: approveDecisions, onSuccess: refresh });
  const undo = useMutation({ mutationFn: undoDecision, onSuccess: refresh });

  const totalPages = decisions.data?.totalPages ?? 1;
  // Approving the last page empties it, which leaves the page number behind.
  if (decisions.data && page > totalPages) setPage(totalPages);

  const busyId = approve.isPending
    ? 'ids' in approve.variables
      ? approve.variables.ids[0]
      : null
    : undo.isPending
      ? undo.variables
      : null;
  const mostConfident = decisions.data?.items.at(-1)?.confidence ?? 0;
  const view = VIEWS.find((item) => item.status === status);

  return (
    <>
      <PageHeader
        title="Decisions"
        description="What the assistant did with your imports, least confident first. It has already taken effect."
        actions={
          <>
            <select
              aria-label="Which decisions to show"
              value={status}
              onChange={(event) => {
                setStatus(event.target.value as DecisionStatus);
                setPage(1);
              }}
            >
              {VIEWS.map((item) => (
                <option key={item.status} value={item.status}>
                  {item.label}
                </option>
              ))}
            </select>

            {status === 'open' && (mostConfident >= CONFIDENT || totalPages > 1) && (
              <button
                type="button"
                className="button"
                disabled={approve.isPending}
                onClick={() => {
                  const createdBefore = new Date(decisions.dataUpdatedAt).toISOString();
                  if (confirm(`Approve every decision at ${String(CONFIDENT)}% or more?`)) {
                    approve.mutate({ minConfidence: CONFIDENT, createdBefore });
                  }
                }}
              >
                {approve.isPending && busyId === null && <Spinner label="Approving" />}
                approve {CONFIDENT}%+
              </button>
            )}
          </>
        }
      />

      {review.data && <Progress status={review.data} />}

      {decisions.isError && <p className="error">{decisions.error.message}</p>}
      {approve.isError && <p className="error">{approve.error.message}</p>}
      {undo.isError && <p className="error">{undo.error.message}</p>}
      {decisions.isPending && <LoadingLine>Loading decisions…</LoadingLine>}
      {decisions.data?.items.length === 0 && <p className="dim">{view?.empty}</p>}

      <ul className="card-list">
        {decisions.data?.items.map((decision) => (
          <DecisionCard
            key={decision.id}
            decision={decision}
            accountName={accountName(decision.rule?.accountId ?? null)}
            isBusy={busyId === decision.id}
            onApprove={() => approve.mutate({ ids: [decision.id] })}
            onUndo={() => {
              const warning = undoWarning(decision);
              if (warning === null || confirm(warning)) undo.mutate(decision.id);
            }}
            onDiscuss={() => chat.ask(discussionPrompt(decision))}
          />
        ))}
      </ul>

      {totalPages > 1 && (
        <div className="table-footer">
          <span className="label">{decisions.data?.total ?? 0} decisions</span>
          <div className="pager">
            <span className="label">
              page {page} of {totalPages}
            </span>
            <button
              type="button"
              className="button button--ghost"
              disabled={page <= 1}
              onClick={() => setPage(page - 1)}
            >
              prev
            </button>
            <button
              type="button"
              className="button button--ghost"
              disabled={page >= totalPages}
              onClick={() => setPage(page + 1)}
            >
              next
            </button>
          </div>
        </div>
      )}
    </>
  );
}

/** One line on the review in progress, or on why there is not one. */
function Progress({ status }: { status: ReviewStatus }) {
  const queryClient = useQueryClient();
  const start = useMutation({
    mutationFn: startReview,
    onSuccess: (next) => queryClient.setQueryData(['review'], next),
  });

  const { running, pending, batch, error, unresolved, configured } = status;

  if (running) {
    return (
      <div className="notice" role="status">
        <LoadingLine>
          {batch
            ? `Reviewing ${String(batch.count)} transactions from ${dateRange(batch)}. ${String(pending)} left in total.`
            : 'Starting a review…'}
        </LoadingLine>
      </div>
    );
  }

  if (pending > 0) {
    return (
      <div className="notice">
        <span>
          {pending} imported {pending === 1 ? 'transaction has' : 'transactions have'} not been
          reviewed.{' '}
          {error !== null && <span className="error">The last review stopped: {error}</span>}
          {!configured && 'The assistant needs AI_API_KEY to be set. Rules still apply.'}
        </span>
        {configured && (
          <button
            type="button"
            className="button"
            disabled={start.isPending}
            onClick={() => start.mutate()}
          >
            {error === null ? 'review now' : 'try again'}
          </button>
        )}
      </div>
    );
  }

  if (unresolved > 0) {
    return (
      <div className="notice">
        <span>
          The last review could not settle {unresolved}{' '}
          {unresolved === 1 ? 'transaction' : 'transactions'}.
        </span>
        <Link className="button" to="/transactions?uncategorized=true">
          show uncategorized
        </Link>
      </div>
    );
  }

  return null;
}

function DecisionCard({
  decision,
  accountName,
  isBusy,
  onApprove,
  onUndo,
  onDiscuss,
}: {
  decision: Decision;
  /** The account its rule is limited to. */
  accountName: string | null;
  isBusy: boolean;
  onApprove: () => void;
  onUndo: () => void;
  onDiscuss: () => void;
}) {
  const { status, confidence, transactions, transactionCount, rule } = decision;
  const isOpen = status === 'open';
  const [only] = transactionCount === 1 ? transactions : [];

  return (
    <li className="card card--wrap decision">
      <div className="decision__confidence" title="How sure the assistant was">
        <span className="mono">{confidence}%</span>
        <div className={`meter${confidence < UNSURE ? ' meter--unsure' : ''}`}>
          <span className="meter__fill" style={{ width: `${String(confidence)}%` }} />
        </div>
      </div>

      <div className="card__main decision__main">
        <span>{decision.summary}</span>
        {rule !== null && rule.pattern !== null && (
          <span className="dim cell-note">
            <code className="mono">/{rule.pattern}/i</code>
            {describeLimits(rule, accountName).map((limit) => ` · ${limit}`)}
          </span>
        )}
        {only && <TransactionLine transaction={only} />}
        <span className="dim">{decision.reason}</span>
        {decision.note !== null && <span className="cell-note">You said: {decision.note}</span>}
        {transactionCount > 1 && (
          <TransactionList transactions={transactions} total={transactionCount} />
        )}
        {decision.reviewRunId !== null && (
          <Link
            className="decision__source cell-note"
            to={`/audit/reviews/${decision.reviewRunId}`}
          >
            See the review it was made in
          </Link>
        )}
        {!isOpen && decision.resolvedAt !== null && (
          <span className="dim cell-note">
            {VIEWS.find((item) => item.status === status)?.label}{' '}
            {formatDateTime(decision.resolvedAt)}
          </span>
        )}
      </div>

      <div className="card__actions">
        {isBusy && <Spinner label="Saving your answer" />}
        <button type="button" className="button button--ghost" onClick={onDiscuss}>
          discuss
        </button>
        {(isOpen || status === 'approved') && (
          <button type="button" className="button button--ghost" disabled={isBusy} onClick={onUndo}>
            undo
          </button>
        )}
        {isOpen && (
          <button type="button" className="button" disabled={isBusy} onClick={onApprove}>
            approve
          </button>
        )}
      </div>
    </li>
  );
}

function TransactionList({
  transactions,
  total,
}: {
  transactions: DecisionTransaction[];
  total: number;
}) {
  const [isExpanded, setExpanded] = useState(false);
  const hidden = total - transactions.length;

  return (
    <>
      <button
        type="button"
        className="disclosure cell-note"
        aria-expanded={isExpanded}
        onClick={() => setExpanded(!isExpanded)}
      >
        <span className="disclosure__mark mono" aria-hidden>
          {isExpanded ? '−' : '+'}
        </span>
        {total} transactions
      </button>
      {isExpanded && (
        <>
          {transactions.map((transaction) => (
            <TransactionLine key={transaction.id} transaction={transaction} isNamed />
          ))}
          {hidden > 0 && <span className="dim cell-note">and {hidden} more</span>}
        </>
      )}
    </>
  );
}

function TransactionLine({
  transaction,
  isNamed = false,
}: {
  transaction: DecisionTransaction;
  /** Repeats the description, for when it is not already in the summary. */
  isNamed?: boolean;
}) {
  const { postedAt, accountBank, accountName, description, amountMinor, currency } = transaction;
  return (
    <span className="cell-note decision__transaction">
      <span className="mono dim">{formatDate(postedAt)}</span>
      {isNamed && <span>{description}</span>}
      <span className={`mono ${amountMinor < 0 ? 'amount--negative' : 'amount--positive'}`}>
        {formatMoney(amountMinor, currency)}
      </span>
      <span className="dim">
        {accountBank} · {accountName}
      </span>
      {transaction.from !== transaction.to && (
        <span>
          {transaction.from ?? 'uncategorized'} → {transaction.to ?? 'uncategorized'}
        </span>
      )}
    </span>
  );
}

/** Only for the two kinds that reach further than the card shows. */
function undoWarning({ kind }: Decision): string | null {
  switch (kind) {
    case 'create_rule':
      return 'Delete this rule? Everything it categorized becomes uncategorized, including in later imports.';
    case 'create_category':
      return 'Delete this category? Its transactions become uncategorized, and its rules and budget go with it.';
    default:
      return null;
  }
}

/**
 * Written into the chat box, not sent, so you can say what is wrong. The id is
 * what lets the assistant look the decision up.
 */
function discussionPrompt({ id, summary }: Decision): string {
  return `About decision ${id}, "${summary}":\n\n`;
}
