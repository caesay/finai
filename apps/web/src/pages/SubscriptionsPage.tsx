import type { ReviewStatus, Subscription } from '@finai/shared';
import { HOME_CURRENCY } from '@finai/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';

import {
  listSubscriptions,
  scanForSubscriptions,
  setSubscriptionStatus,
} from '../api/subscriptions.js';
import { HomeMoney } from '../components/HomeMoney.js';
import { PageHeader } from '../components/Shell.js';
import { LoadingLine, Spinner } from '../components/Spinner.js';
import { SubscriptionDialog } from '../components/SubscriptionDialog.js';
import { formatDate, formatMoney } from '../lib/money.js';
import { refreshAll } from '../lib/refresh.js';
import { useReviewStatus } from '../lib/review.js';
import {
  byNextPayment,
  describeCycle,
  describeDue,
  describeMatcher,
  dueWithin,
  sumOf,
} from '../lib/subscriptions.js';

/** Below this the assistant was guessing. */
const UNSURE = 70;

const DUE_DAYS = 30;

const VIEWS = [
  {
    status: 'suggested',
    label: 'Suggested',
    empty: 'No suggestions. The assistant looks for subscriptions whenever something is imported.',
  },
  {
    status: 'live',
    label: 'Live',
    empty: 'No live subscriptions yet. Add one, or accept a suggestion.',
  },
  { status: 'archived', label: 'Archived', empty: 'Nothing archived.' },
] as const;

type View = (typeof VIEWS)[number]['status'];

/** Everything that charges again by itself. The open tab lives in the URL. */
export function SubscriptionsPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const [editing, setEditing] = useState<Subscription | 'new' | null>(null);
  const review = useReviewStatus();
  const subscriptions = useQuery({ queryKey: ['subscriptions'], queryFn: listSubscriptions });

  const groups = {
    suggested: (subscriptions.data ?? [])
      .filter((item) => item.status === 'suggested')
      .sort((a, b) => (b.confidence ?? 0) - (a.confidence ?? 0)),
    live: (subscriptions.data ?? []).filter((item) => item.status === 'live').sort(byNextPayment),
    archived: (subscriptions.data ?? [])
      .filter((item) => item.status === 'archived')
      .sort((a, b) => (b.archivedAt ?? '').localeCompare(a.archivedAt ?? '')),
  };

  const requested = VIEWS.find((item) => item.status === searchParams.get('view'))?.status;
  const view: View =
    requested ?? (groups.live.length === 0 && groups.suggested.length > 0 ? 'suggested' : 'live');

  return (
    <>
      <PageHeader
        title="Subscriptions"
        description="What charges you again by itself, and when it is next due."
        actions={
          <>
            {review.data && <ScanButton status={review.data} />}
            <button type="button" className="button" onClick={() => setEditing('new')}>
              add subscription
            </button>
          </>
        }
      />

      {editing !== null && (
        <SubscriptionDialog
          {...(editing === 'new' ? {} : { subscription: editing })}
          onClose={() => setEditing(null)}
        />
      )}

      {review.data?.scanning && (
        <div className="notice" role="status">
          <LoadingLine>
            The assistant is looking through your history. Suggestions appear here as it finds them.
          </LoadingLine>
        </div>
      )}

      {subscriptions.data && <Summary live={groups.live} />}

      <div className="tabs" role="tablist">
        {VIEWS.map(({ status, label }) => (
          <button
            key={status}
            type="button"
            role="tab"
            aria-selected={view === status}
            className={`label tab${view === status ? ' tab--active' : ''}`}
            onClick={() => setSearchParams({ view: status }, { replace: true })}
          >
            {label}
            <span className="tab__count">{groups[status].length}</span>
          </button>
        ))}
      </div>

      {subscriptions.isError && <p className="error">{subscriptions.error.message}</p>}
      {subscriptions.isPending && <LoadingLine>Loading subscriptions…</LoadingLine>}

      {subscriptions.data &&
        (groups[view].length === 0 ? (
          <p className="dim">{VIEWS.find((item) => item.status === view)?.empty}</p>
        ) : view === 'suggested' ? (
          <Suggestions items={groups.suggested} onEdit={setEditing} />
        ) : (
          <SubscriptionTable items={groups[view]} isArchived={view === 'archived'} />
        ))}
    </>
  );
}

function ScanButton({ status }: { status: ReviewStatus }) {
  const queryClient = useQueryClient();
  const scan = useMutation({
    mutationFn: scanForSubscriptions,
    onSuccess: (next) => queryClient.setQueryData(['review'], next),
  });

  return (
    <>
      {scan.isError && <span className="error">{scan.error.message}</span>}
      <button
        type="button"
        className="button button--ghost"
        disabled={!status.configured || status.scanning || scan.isPending}
        title={
          status.configured
            ? 'Have the assistant look through everything imported so far'
            : 'The assistant needs AI_API_KEY to be set'
        }
        onClick={() => scan.mutate()}
      >
        {status.scanning && <Spinner label="Searching" />}
        find in history
      </button>
    </>
  );
}

function Summary({ live }: { live: Subscription[] }) {
  const money = (amountMinor: number) => formatMoney(amountMinor, HOME_CURRENCY);
  const dueMinor = live.reduce((total, item) => total + dueWithin(item, DUE_DAYS), 0);
  const dueCount = live.filter((item) => dueWithin(item, DUE_DAYS) > 0).length;
  const overdue = live.filter((item) => item.overdue).length;
  const withoutRate = live.filter((item) => item.homeAmountMinor === null).length;

  return (
    <div className="stat-grid">
      <div className="stat">
        <span className="label">a month</span>
        <span className="stat__value mono">{money(sumOf(live, 'homeMonthlyMinor'))}</span>
        <span className="stat__hint">
          {withoutRate > 0
            ? `without ${String(withoutRate)} that ${withoutRate === 1 ? 'has' : 'have'} no exchange rate yet`
            : 'yearly ones spread over twelve months'}
        </span>
      </div>
      <div className="stat">
        <span className="label">a year</span>
        <span className="stat__value mono">{money(sumOf(live, 'homeYearlyMinor'))}</span>
      </div>
      <div className="stat">
        <span className="label">due in {DUE_DAYS} days</span>
        <span className="stat__value mono">{money(dueMinor)}</span>
        <span className="stat__hint">
          {dueCount} {dueCount === 1 ? 'subscription' : 'subscriptions'}
        </span>
      </div>
      <div className="stat">
        <span className="label">live</span>
        <span className="stat__value mono">{live.length}</span>
        {overdue > 0 && <span className="stat__hint">{overdue} overdue</span>}
      </div>
    </div>
  );
}

function SubscriptionTable({ items, isArchived }: { items: Subscription[]; isArchived: boolean }) {
  const navigate = useNavigate();

  return (
    <div className="table-wrap">
      <table className="table">
        <thead>
          <tr>
            <th>Name</th>
            <th>Cycle</th>
            <th>{isArchived ? 'Last payment' : 'Next payment'}</th>
            <th className="th--number">Price</th>
            <th className="th--number">A month</th>
          </tr>
        </thead>
        <tbody>
          {items.map((item) => {
            const date = isArchived ? (item.lastPayment?.postedAt ?? null) : item.nextPaymentAt;
            return (
              <tr
                key={item.id}
                className="subscription-row"
                onClick={() => void navigate(`/subscriptions/${item.id}`)}
              >
                <td>
                  <div className="category-cell">
                    <Link
                      className="subscription-link"
                      to={`/subscriptions/${item.id}`}
                      onClick={(event) => event.stopPropagation()}
                    >
                      {item.name}
                    </Link>
                    <Flags subscription={item} />
                  </div>
                </td>
                <td>{describeCycle(item.cycle)}</td>
                <td>
                  {date === null ? (
                    <span className="dim">{isArchived ? 'none linked' : 'not known'}</span>
                  ) : (
                    <div className="cell-stack">
                      <span className="mono">{formatDate(date)}</span>
                      <span className="dim cell-note">{describeDue(date)}</span>
                    </div>
                  )}
                </td>
                <td className="td--number mono">
                  <HomeMoney
                    amountMinor={item.amountMinor}
                    currency={item.currency}
                    homeAmountMinor={item.homeAmountMinor}
                  />
                </td>
                <td className="td--number mono">
                  {item.homeMonthlyMinor === null
                    ? '—'
                    : formatMoney(item.homeMonthlyMinor, HOME_CURRENCY)}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/** What needs a second look: a payment that is missing, or one that should not be there. */
export function Flags({ subscription }: { subscription: Subscription }) {
  return (
    <>
      {subscription.overdue && (
        <span
          className="chip chip--warning"
          title="The payment that was due has not turned up. It may have been cancelled, or its bank text or price may have changed."
        >
          overdue
        </span>
      )}
      {subscription.chargedSinceArchived && (
        <span className="chip chip--warning" title="There is a payment from after it was archived">
          still charging
        </span>
      )}
    </>
  );
}

function Suggestions({
  items,
  onEdit,
}: {
  items: Subscription[];
  onEdit: (subscription: Subscription) => void;
}) {
  const queryClient = useQueryClient();
  const answer = useMutation({
    mutationFn: ({ id, status }: { id: string; status: 'live' | 'dismissed' }) =>
      setSubscriptionStatus(id, status),
    onSuccess: () => refreshAll(queryClient),
  });

  return (
    <>
      {answer.isError && <p className="error">{answer.error.message}</p>}
      <ul className="card-list">
        {items.map((item) => {
          const isBusy = answer.isPending && answer.variables.id === item.id;
          const confidence = item.confidence ?? 0;
          return (
            <li key={item.id} className="card card--wrap decision">
              {item.confidence !== null && (
                <div className="decision__confidence" title="How sure the assistant was">
                  <span className="mono">{confidence}%</span>
                  <div className={`meter${confidence < UNSURE ? ' meter--unsure' : ''}`}>
                    <span className="meter__fill" style={{ width: `${String(confidence)}%` }} />
                  </div>
                </div>
              )}

              <div className="card__main decision__main">
                <Link className="subscription-link" to={`/subscriptions/${item.id}`}>
                  {item.name}
                </Link>
                <span>
                  <span className="mono">{formatMoney(item.amountMinor, item.currency)}</span>{' '}
                  {describeCycle(item.cycle).toLowerCase()}
                  {item.currency !== HOME_CURRENCY && item.homeAmountMinor !== null && (
                    <span className="mono dim">
                      {' '}
                      ({formatMoney(item.homeAmountMinor, HOME_CURRENCY)})
                    </span>
                  )}
                </span>
                {item.reason !== null && <span className="dim">{item.reason}</span>}
                <span className="dim cell-note">
                  {[
                    `${String(item.paymentCount)} ${item.paymentCount === 1 ? 'payment' : 'payments'}`,
                    ...(item.lastPayment ? [`last ${formatDate(item.lastPayment.postedAt)}`] : []),
                    ...describeMatcher(item, item.accountName),
                  ].join(' · ')}
                </span>
              </div>

              <div className="card__actions">
                {isBusy && <Spinner label="Saving your answer" />}
                <button
                  type="button"
                  className="button button--ghost"
                  disabled={isBusy}
                  title="It will not be suggested again"
                  onClick={() => answer.mutate({ id: item.id, status: 'dismissed' })}
                >
                  dismiss
                </button>
                <button
                  type="button"
                  className="button button--ghost"
                  disabled={isBusy}
                  onClick={() => onEdit(item)}
                >
                  edit and accept
                </button>
                <button
                  type="button"
                  className="button"
                  disabled={isBusy}
                  onClick={() => answer.mutate({ id: item.id, status: 'live' })}
                >
                  accept
                </button>
              </div>
            </li>
          );
        })}
      </ul>
    </>
  );
}
