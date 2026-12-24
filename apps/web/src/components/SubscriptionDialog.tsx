import type {
  CycleUnit,
  Subscription,
  SubscriptionInput,
  SubscriptionPreviewRequest,
  SubscriptionPreviewRow,
} from '@finai/shared';
import { HOME_CURRENCY } from '@finai/shared';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';

import { listAccounts } from '../api/finance.js';
import {
  createSubscription,
  previewSubscription,
  setSubscriptionStatus,
  updateSubscription,
} from '../api/subscriptions.js';
import { formatDate, parseMoney, toAmountInput } from '../lib/money.js';
import { refreshAll } from '../lib/refresh.js';
import { HomeMoney } from './HomeMoney.js';
import { Modal } from './Modal.js';
import { LoadingLine, Spinner } from './Spinner.js';

const PREVIEW_DELAY_MS = 400;

const OUTCOMES: Record<SubscriptionPreviewRow['outcome'], string> = {
  link: 'payment',
  'too-soon': 'too soon after another',
  'other-subscription': 'belongs to another subscription',
};

/** An optional amount: empty is no limit, and anything unreadable is a mistake. */
function parseLimit(text: string): { value: number | null; isValid: boolean } {
  if (text.trim() === '') return { value: null, isValid: true };
  const value = parseMoney(text);
  return { value, isValid: value !== null && value >= 0 };
}

/**
 * Adds or changes a subscription. Saving a suggestion also accepts it, since
 * putting it right is as good as agreeing with it.
 */
export function SubscriptionDialog({
  subscription,
  onClose,
}: {
  /** Omitted when adding one. */
  subscription?: Subscription;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const accounts = useQuery({ queryKey: ['accounts'], queryFn: listAccounts });
  const isSuggestion = subscription?.status === 'suggested';

  const [name, setName] = useState(subscription?.name ?? '');
  const [amount, setAmount] = useState(subscription ? toAmountInput(subscription.amountMinor) : '');
  const [currency, setCurrency] = useState(subscription?.currency ?? HOME_CURRENCY);
  const [count, setCount] = useState(String(subscription?.cycle.count ?? 1));
  const [unit, setUnit] = useState<CycleUnit>(subscription?.cycle.unit ?? 'month');
  const [nextPaymentAt, setNextPaymentAt] = useState(subscription?.enteredNextPaymentAt ?? '');
  const [notes, setNotes] = useState(subscription?.notes ?? '');
  const [pattern, setPattern] = useState(subscription?.pattern ?? '');
  const [accountId, setAccountId] = useState(subscription?.accountId ?? '');
  const [min, setMin] = useState(limitText(subscription?.minAmountMinor));
  const [max, setMax] = useState(limitText(subscription?.maxAmountMinor));

  const amountMinor = parseMoney(amount);
  const cycle = { unit, count: Number(count) };
  const minimum = parseLimit(min);
  const maximum = parseLimit(max);

  const problem =
    amount !== '' && (amountMinor === null || amountMinor <= 0)
      ? 'The price has to be a number above zero.'
      : !minimum.isValid || !maximum.isValid
        ? 'A limit is not a number.'
        : minimum.value !== null && maximum.value !== null && minimum.value > maximum.value
          ? 'The smallest amount is larger than the largest.'
          : null;
  const hasCycle = Number.isInteger(cycle.count) && cycle.count > 0;
  const input: SubscriptionInput | null =
    problem === null &&
    name.trim() !== '' &&
    amountMinor !== null &&
    currency.length === 3 &&
    hasCycle
      ? {
          name: name.trim(),
          amountMinor,
          currency,
          cycle,
          nextPaymentAt: nextPaymentAt || null,
          notes: notes.trim() || null,
          pattern: pattern.trim() || null,
          accountId: accountId || null,
          minAmountMinor: minimum.value,
          maxAmountMinor: maximum.value,
        }
      : null;

  const request: SubscriptionPreviewRequest | null =
    pattern.trim() !== '' && problem === null && hasCycle
      ? {
          pattern: pattern.trim(),
          accountId: accountId || null,
          minAmountMinor: minimum.value,
          maxAmountMinor: maximum.value,
          cycle,
          ...(subscription ? { subscriptionId: subscription.id } : {}),
        }
      : null;

  const save = useMutation({
    mutationFn: async (values: SubscriptionInput) => {
      if (!subscription) return createSubscription(values);
      const saved = await updateSubscription(subscription.id, values);
      return isSuggestion ? setSubscriptionStatus(subscription.id, 'live') : saved;
    },
    onSuccess: async () => {
      onClose();
      await refreshAll(queryClient);
    },
  });

  return (
    <Modal
      title={subscription ? `Edit ${subscription.name}` : 'Add a subscription'}
      onClose={onClose}
      footer={
        <>
          <span className="error">{save.isError ? save.error.message : problem}</span>
          <button
            type="submit"
            form="subscription-form"
            className="button"
            disabled={input === null || save.isPending}
          >
            {save.isPending && <Spinner label="Saving the subscription" />}
            {isSuggestion ? 'save and accept' : 'save'}
          </button>
        </>
      }
    >
      <form
        id="subscription-form"
        className="budget-form"
        onSubmit={(event) => {
          event.preventDefault();
          if (input) save.mutate(input);
        }}
      >
        <div className="form__row">
          <label className="field">
            <span className="label">name</span>
            <input
              value={name}
              autoFocus
              required
              maxLength={120}
              onChange={(event) => setName(event.target.value)}
            />
          </label>
          <label className="field field--narrow">
            <span className="label">price</span>
            <input
              value={amount}
              inputMode="decimal"
              required
              onChange={(event) => setAmount(event.target.value)}
            />
          </label>
          <label className="field field--narrow">
            <span className="label">currency</span>
            <input
              value={currency}
              minLength={3}
              maxLength={3}
              required
              onChange={(event) => setCurrency(event.target.value.toUpperCase())}
            />
          </label>
        </div>

        <div className="form__row">
          <label className="field field--narrow">
            <span className="label">every</span>
            <input
              type="number"
              min={1}
              max={99}
              required
              value={count}
              onChange={(event) => setCount(event.target.value)}
            />
          </label>
          <label className="field field--narrow">
            <span className="label">period</span>
            <select value={unit} onChange={(event) => setUnit(event.target.value as CycleUnit)}>
              {(['week', 'month', 'year'] as const).map((option) => (
                <option key={option} value={option}>
                  {count === '1' ? option : `${option}s`}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span className="label">next payment</span>
            <input
              type="date"
              value={nextPaymentAt}
              onChange={(event) => setNextPaymentAt(event.target.value)}
            />
          </label>
        </div>
        <p className="dim form__hint">
          The date only matters until a payment is linked. After that it follows from the last one.
        </p>

        <label className="field">
          <span className="label">notes</span>
          <textarea
            rows={2}
            value={notes}
            maxLength={2000}
            onChange={(event) => setNotes(event.target.value)}
          />
        </label>

        <h2 className="label">Which payments belong to it</h2>
        <div className="form__row">
          <label className="field">
            <span className="label">bank text matches</span>
            <input
              className="mono"
              value={pattern}
              maxLength={300}
              placeholder="apple\.com/bill"
              onChange={(event) => setPattern(event.target.value)}
            />
          </label>
          <label className="field field--narrow">
            <span className="label">at least ({HOME_CURRENCY})</span>
            <input
              value={min}
              inputMode="decimal"
              placeholder="no limit"
              onChange={(event) => setMin(event.target.value)}
            />
          </label>
          <label className="field field--narrow">
            <span className="label">at most ({HOME_CURRENCY})</span>
            <input
              value={max}
              inputMode="decimal"
              placeholder="no limit"
              onChange={(event) => setMax(event.target.value)}
            />
          </label>
          <label className="field">
            <span className="label">account</span>
            <select value={accountId} onChange={(event) => setAccountId(event.target.value)}>
              <option value="">any account</option>
              {(accounts.data ?? []).map((account) => (
                <option key={account.id} value={account.id}>
                  {account.bank} — {account.name}
                </option>
              ))}
            </select>
          </label>
        </div>
        <p className="dim form__hint">
          The text is a regular expression, and plain words work too. Set the amounts when the same
          merchant charges you for other things. Leave the text empty to link payments by hand.
        </p>
      </form>

      <Preview request={request} />
    </Modal>
  );
}

/** The payments these settings would link, kept up to date while typing. */
function Preview({ request }: { request: SubscriptionPreviewRequest | null }) {
  const wanted = request === null ? null : JSON.stringify(request);
  const [settled, setSettled] = useState(wanted);

  useEffect(() => {
    const timer = setTimeout(() => setSettled(wanted), PREVIEW_DELAY_MS);
    return () => clearTimeout(timer);
  }, [wanted]);

  const preview = useQuery({
    queryKey: ['subscriptions', 'preview', settled],
    queryFn: () => previewSubscription(JSON.parse(settled ?? '') as SubscriptionPreviewRequest),
    enabled: settled !== null,
    placeholderData: keepPreviousData,
    retry: false,
  });

  if (request === null) return null;
  if (preview.isError) return <p className="error">{preview.error.message}</p>;
  if (!preview.data) return <LoadingLine>Looking for payments…</LoadingLine>;

  const { rows, linkCount } = preview.data;
  return (
    <>
      <p className="dim loading-line">
        {linkCount === 0
          ? 'Nothing so far would be linked.'
          : `${String(linkCount)} ${linkCount === 1 ? 'payment' : 'payments'} so far would be linked.`}
        {(preview.isFetching || settled !== wanted) && <Spinner label="Checking again" />}
      </p>
      {rows.length > 0 && (
        <div className="table-wrap subscription-preview">
          <table className="table">
            <tbody>
              {rows.map((row) => (
                <tr key={row.id}>
                  <td className="mono nowrap">{formatDate(row.postedAt)}</td>
                  <td>
                    <div className="cell-stack">
                      <span>{row.description}</span>
                      <span className="dim cell-note">
                        {row.accountBank} · {row.accountName}
                      </span>
                    </div>
                  </td>
                  <td className={row.outcome === 'link' ? undefined : 'dim'}>
                    {OUTCOMES[row.outcome]}
                  </td>
                  <td className="td--number mono">
                    <HomeMoney
                      amountMinor={row.amountMinor}
                      currency={row.currency}
                      homeAmountMinor={row.homeAmountMinor}
                    />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}

function limitText(amountMinor: number | null | undefined): string {
  return amountMinor === null || amountMinor === undefined ? '' : toAmountInput(amountMinor);
}
