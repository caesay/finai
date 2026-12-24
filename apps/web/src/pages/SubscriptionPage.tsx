import type { Subscription, SubscriptionStatus, Transaction } from '@finai/shared';
import { HOME_CURRENCY } from '@finai/shared';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';

import { listTransactions } from '../api/finance.js';
import {
  deleteSubscription,
  getSubscription,
  linkTransaction,
  setSubscriptionStatus,
  unlinkTransaction,
} from '../api/subscriptions.js';
import { useChatController } from '../chat/ChatContext.js';
import { HomeMoney } from '../components/HomeMoney.js';
import { PageHeader } from '../components/Shell.js';
import { LoadingLine, Spinner } from '../components/Spinner.js';
import { SubscriptionDialog } from '../components/SubscriptionDialog.js';
import { formatDate, formatMoney } from '../lib/money.js';
import { refreshAll } from '../lib/refresh.js';
import {
  describeCycle,
  describeDue,
  describeMatcher,
  STATUS_LABELS,
} from '../lib/subscriptions.js';
import { Flags } from './SubscriptionsPage.js';

const PAGE_SIZE = 25;
const SEARCH_SIZE = 10;
const SEARCH_DELAY_MS = 300;

type Answer = Exclude<SubscriptionStatus, 'suggested'>;

/** One subscription, and every payment made for it. */
export function SubscriptionPage() {
  const { id = '' } = useParams();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const chat = useChatController();
  const [isEditing, setEditing] = useState(false);

  const subscription = useQuery({
    queryKey: ['subscriptions', id],
    queryFn: () => getSubscription(id),
  });

  const changeStatus = useMutation({
    mutationFn: (status: Answer) => setSubscriptionStatus(id, status),
    onSuccess: async (_, status) => {
      if (status === 'dismissed') void navigate('/subscriptions?view=suggested');
      await refreshAll(queryClient);
    },
  });
  const remove = useMutation({
    mutationFn: () => deleteSubscription(id),
    onSuccess: async () => {
      // Dropped first, or refreshing would ask for something that is gone.
      queryClient.removeQueries({ queryKey: ['subscriptions', id] });
      void navigate('/subscriptions');
      await refreshAll(queryClient);
    },
  });

  const item = subscription.data;
  const isBusy = changeStatus.isPending || remove.isPending;

  const statusButton = (status: Answer, label: string, isGhost = true) => (
    <button
      type="button"
      className={`button${isGhost ? ' button--ghost' : ''}`}
      disabled={isBusy}
      onClick={() => changeStatus.mutate(status)}
    >
      {changeStatus.isPending && changeStatus.variables === status && (
        <Spinner label="Saving the change" />
      )}
      {label}
    </button>
  );

  return (
    <>
      <PageHeader
        title={item?.name ?? 'Subscription'}
        {...(item
          ? {
              description: `${formatMoney(item.amountMinor, item.currency)} ${describeCycle(item.cycle).toLowerCase()}`,
            }
          : {})}
        actions={
          <>
            <Link className="button button--ghost" to="/subscriptions">
              all subscriptions
            </Link>
            {item && (
              <>
                <button
                  type="button"
                  className="button button--ghost"
                  onClick={() =>
                    chat.ask(`About the subscription "${item.name}" (${item.id}):\n\n`)
                  }
                >
                  discuss
                </button>
                <button
                  type="button"
                  className="button button--ghost"
                  disabled={isBusy}
                  onClick={() => {
                    if (
                      confirm(
                        `Delete ${item.name}? Its transactions stay, but are no longer linked.`,
                      )
                    ) {
                      remove.mutate();
                    }
                  }}
                >
                  {remove.isPending && <Spinner label="Deleting the subscription" />}
                  delete
                </button>
                {item.status === 'live' && statusButton('archived', 'archive')}
                {item.status === 'archived' && statusButton('live', 'restore')}
                {item.status === 'suggested' && statusButton('dismissed', 'dismiss')}
                <button
                  type="button"
                  className={`button${item.status === 'suggested' ? ' button--ghost' : ''}`}
                  disabled={isBusy}
                  onClick={() => setEditing(true)}
                >
                  {item.status === 'suggested' ? 'edit and accept' : 'edit'}
                </button>
                {item.status === 'suggested' && statusButton('live', 'accept', false)}
              </>
            )}
          </>
        }
      />

      {subscription.isPending && <LoadingLine>Loading the subscription…</LoadingLine>}
      {subscription.isError && <p className="error">{subscription.error.message}</p>}
      {changeStatus.isError && <p className="error">{changeStatus.error.message}</p>}
      {remove.isError && <p className="error">{remove.error.message}</p>}

      {item && isEditing && (
        <SubscriptionDialog subscription={item} onClose={() => setEditing(false)} />
      )}

      {item && (
        <>
          <Figures subscription={item} />
          <About subscription={item} />
          <Payments subscription={item} />
        </>
      )}
    </>
  );
}

function Figures({ subscription }: { subscription: Subscription }) {
  const { status, nextPaymentAt, lastPayment, homeMonthlyMinor, homeYearlyMinor } = subscription;
  const money = (amountMinor: number | null) =>
    amountMinor === null ? '—' : formatMoney(amountMinor, HOME_CURRENCY);

  return (
    <div className="stat-grid">
      <div className="stat">
        <span className="label">status</span>
        <span className="category-cell">
          <span className={`chip${status === 'live' ? ' chip--ai' : ''}`}>
            {STATUS_LABELS[status]}
          </span>
          <Flags subscription={subscription} />
        </span>
        {subscription.archivedAt !== null && (
          <span className="stat__hint">archived {formatDate(subscription.archivedAt)}</span>
        )}
      </div>
      {status !== 'archived' && (
        <div className="stat">
          <span className="label">next payment</span>
          <span className="stat__value mono">
            {nextPaymentAt === null ? '—' : formatDate(nextPaymentAt)}
          </span>
          {nextPaymentAt !== null && (
            <span className="stat__hint">{describeDue(nextPaymentAt)}</span>
          )}
        </div>
      )}
      <div className="stat">
        <span className="label">a month</span>
        <span className="stat__value mono">{money(homeMonthlyMinor)}</span>
        <span className="stat__hint">{money(homeYearlyMinor)} a year</span>
      </div>
      <div className="stat">
        <span className="label">paid so far</span>
        <span className="stat__value mono">{money(subscription.totalPaidHomeMinor)}</span>
        <span className="stat__hint">
          {subscription.paymentCount} {subscription.paymentCount === 1 ? 'payment' : 'payments'}
          {lastPayment && `, last ${formatDate(lastPayment.postedAt)}`}
        </span>
      </div>
    </div>
  );
}

function About({ subscription }: { subscription: Subscription }) {
  const { pattern, notes, reason, confidence, accountName } = subscription;
  const limits = describeMatcher(subscription, accountName);

  return (
    <div className="card section">
      <div className="card__main">
        <span className="label">how payments are recognised</span>
        {pattern === null ? (
          <span>By hand only. Nothing is linked until you link it.</span>
        ) : (
          <span>
            Bank text matching <code className="mono">/{pattern}/i</code>
            {limits.map((limit) => `, ${limit}`)}, and not too soon after the last one.
          </span>
        )}
        {reason !== null && (
          <span className="dim">
            Suggested by the assistant
            {confidence !== null && ` at ${String(confidence)}%`}: {reason}
          </span>
        )}
        {notes !== null && <span className="rule__note">{notes}</span>}
      </div>
    </div>
  );
}

function Payments({ subscription }: { subscription: Subscription }) {
  const { id } = subscription;
  const queryClient = useQueryClient();
  const [page, setPage] = useState(1);
  const [isLinking, setLinking] = useState(false);

  const query = { subscriptionId: id, page, pageSize: PAGE_SIZE };
  const payments = useQuery({
    queryKey: ['transactions', query],
    queryFn: () => listTransactions(query),
    placeholderData: keepPreviousData,
  });
  const unlink = useMutation({
    mutationFn: (transactionId: string) => unlinkTransaction(id, transactionId),
    onSuccess: () => refreshAll(queryClient),
  });

  const totalPages = payments.data?.totalPages ?? 1;
  // Unlinking the last row of the last page leaves the page number behind.
  if (payments.data && !payments.isPlaceholderData && page > totalPages) setPage(totalPages);

  return (
    <>
      <div className="page-header">
        <h2 className="label">Payments</h2>
        <button
          type="button"
          className="button button--ghost"
          onClick={() => setLinking((open) => !open)}
        >
          {isLinking ? 'done linking' : 'link a transaction'}
        </button>
      </div>

      {isLinking && <LinkSearch subscription={subscription} />}

      {payments.isError && <p className="error">{payments.error.message}</p>}
      {unlink.isError && <p className="error">{unlink.error.message}</p>}
      {payments.isPending && <LoadingLine>Loading payments…</LoadingLine>}

      {payments.data && (
        <TransactionRows
          items={payments.data.items}
          empty="No payments are linked yet."
          action={(transaction) => (
            <button
              type="button"
              className="button button--ghost"
              disabled={unlink.isPending}
              title="It stays unlinked from this subscription"
              onClick={() => unlink.mutate(transaction.id)}
            >
              {unlink.isPending && unlink.variables === transaction.id && (
                <Spinner label="Unlinking" />
              )}
              unlink
            </button>
          )}
        />
      )}

      {totalPages > 1 && (
        <div className="table-footer">
          <span className="label">{payments.data?.total ?? 0} payments</span>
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

/** Finds a payment the settings did not catch, such as one after a price rise. */
function LinkSearch({ subscription }: { subscription: Subscription }) {
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState(subscription.name);
  const [search, setSearch] = useState(subscription.name);

  useEffect(() => {
    const timer = setTimeout(() => setSearch(draft.trim()), SEARCH_DELAY_MS);
    return () => clearTimeout(timer);
  }, [draft]);

  const query = { search, pageSize: SEARCH_SIZE };
  const found = useQuery({
    queryKey: ['transactions', query],
    queryFn: () => listTransactions(query),
    enabled: search !== '',
    placeholderData: keepPreviousData,
  });
  const link = useMutation({
    mutationFn: (transactionId: string) => linkTransaction(subscription.id, transactionId),
    onSuccess: () => refreshAll(queryClient),
  });

  return (
    <div className="section">
      <div className="filters">
        <input
          className="filters__search"
          value={draft}
          autoFocus
          aria-label="Search transactions to link"
          placeholder="Search description, notes or account…"
          onChange={(event) => setDraft(event.target.value)}
        />
        {found.isFetching && <Spinner label="Searching" />}
      </div>
      {found.isError && <p className="error">{found.error.message}</p>}
      {link.isError && <p className="error">{link.error.message}</p>}
      {search !== '' && found.data && (
        <>
          <TransactionRows
            items={found.data.items}
            empty="No transactions match."
            action={(transaction) =>
              transaction.subscription?.id === subscription.id ? (
                <span className="dim">linked</span>
              ) : (
                <button
                  type="button"
                  className="button button--ghost"
                  disabled={link.isPending}
                  onClick={() => link.mutate(transaction.id)}
                >
                  {link.isPending && link.variables === transaction.id && (
                    <Spinner label="Linking" />
                  )}
                  {transaction.subscription ? 'move here' : 'link'}
                </button>
              )
            }
          />
          {found.data.total > SEARCH_SIZE && (
            <p className="dim cell-note">
              Showing the newest {SEARCH_SIZE} of {found.data.total}. Search for more of the text to
              narrow it down.
            </p>
          )}
        </>
      )}
    </div>
  );
}

function TransactionRows({
  items,
  empty,
  action,
}: {
  items: Transaction[];
  empty: string;
  action: (transaction: Transaction) => React.ReactNode;
}) {
  return (
    <div className="table-wrap">
      <table className="table">
        <thead>
          <tr>
            <th>Date</th>
            <th>Description</th>
            <th>Account</th>
            <th className="th--number">Amount</th>
            <th aria-label="Actions" />
          </tr>
        </thead>
        <tbody>
          {items.map((transaction) => (
            <tr key={transaction.id}>
              <td className="mono nowrap">{formatDate(transaction.postedAt)}</td>
              <td>
                <div className="cell-stack">
                  <span>{transaction.description}</span>
                  {transaction.notes !== null && (
                    <span className="dim cell-note">{transaction.notes}</span>
                  )}
                </div>
              </td>
              <td className="dim">
                {transaction.accountBank} · {transaction.accountName}
              </td>
              <td className="td--number mono">
                <HomeMoney
                  amountMinor={transaction.amountMinor}
                  currency={transaction.currency}
                  homeAmountMinor={transaction.homeAmountMinor}
                  exchangeRate={transaction.exchangeRate}
                />
              </td>
              <td className="td--number">{action(transaction)}</td>
            </tr>
          ))}
          {items.length === 0 && (
            <tr>
              <td colSpan={5} className="dim table__empty">
                {empty}
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  );
}
