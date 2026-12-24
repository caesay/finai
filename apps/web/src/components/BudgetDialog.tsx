import type {
  BudgetAmount,
  BudgetMonth,
  BudgetPeriod,
  BudgetScope,
  BudgetSetting,
  Category,
} from '@finai/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';

import { assignBudget } from '../api/budgets.js';
import { listCategories } from '../api/finance.js';
import { formatMoney, parseMoney, toAmountInput } from '../lib/money.js';
import { formatMonth, monthNumber, toMonth, yearOf } from '../lib/month.js';
import { Modal } from './Modal.js';
import { LoadingLine, Spinner } from './Spinner.js';

/**
 * Adds, changes and stops budgets. Changes are made from the month the page is
 * showing, which is what "from August" means in the form.
 */
export function BudgetDialog({ view, onClose }: { view: BudgetMonth; onClose: () => void }) {
  /** The category being edited, or 'new'. */
  const [editing, setEditing] = useState<string | null>(view.settings.length === 0 ? 'new' : null);

  const categories = useQuery({ queryKey: ['categories'], queryFn: listCategories });
  const budgeted = new Set(view.settings.map((setting) => setting.categoryId));
  const available = (categories.data ?? []).filter(
    (category) => category.kind === 'expense' && !budgeted.has(category.id),
  );

  const close = () => setEditing(null);

  return (
    <Modal title={`Configure budgets · ${formatMonth(view.month)}`} onClose={onClose}>
      {categories.isPending && <LoadingLine>Loading categories…</LoadingLine>}
      {categories.isError && <p className="error">{categories.error.message}</p>}

      {editing === 'new' && categories.data ? (
        <BudgetForm view={view} categories={available} onDone={close} />
      ) : (
        <div>
          <button
            type="button"
            className="button"
            disabled={available.length === 0}
            onClick={() => setEditing('new')}
          >
            add budget
          </button>
        </div>
      )}

      <ul className="card-list">
        {view.settings.map((setting) => (
          <li key={setting.categoryId} className="card card--wrap">
            <div className="card__main">
              <span className="card__title">
                <span
                  className="swatch"
                  style={{ background: setting.categoryColor }}
                  aria-hidden
                />
                {setting.categoryName}
              </span>
              <span className="dim">
                {setting.current
                  ? describeAmount(setting.current, view.currency)
                  : 'not running this month'}
              </span>
              {setting.next && (
                <span className="label">
                  {setting.next.amount
                    ? `${describeAmount(setting.next.amount, view.currency)} from ${formatMonth(setting.next.month)}`
                    : `stops in ${formatMonth(setting.next.month)}`}
                </span>
              )}
            </div>

            <button
              type="button"
              className="button button--ghost"
              onClick={() => setEditing(editing === setting.categoryId ? null : setting.categoryId)}
            >
              {editing === setting.categoryId ? 'cancel' : 'edit'}
            </button>

            {editing === setting.categoryId && (
              <BudgetForm view={view} setting={setting} onDone={close} />
            )}
          </li>
        ))}
      </ul>
    </Modal>
  );
}

function BudgetForm({
  view,
  setting,
  categories = [],
  onDone,
}: {
  view: BudgetMonth;
  /** Omitted when adding a budget. */
  setting?: BudgetSetting;
  /** The choices when adding one. */
  categories?: Category[];
  onDone: () => void;
}) {
  const queryClient = useQueryClient();
  const initial = setting?.current ?? setting?.next?.amount ?? null;
  const year = yearOf(view.month);
  const isJanuary = monthNumber(view.month) === 1;

  const [categoryId, setCategoryId] = useState(setting?.categoryId ?? '');
  const [amount, setAmount] = useState(initial ? toAmountInput(initial.amountMinor) : '');
  const [period, setPeriod] = useState<BudgetPeriod>(initial?.period ?? 'monthly');
  const [scope, setScope] = useState<BudgetScope>(setting && !isJanuary ? 'month' : 'year');

  const amountMinor = parseMoney(amount);
  const isValid = amountMinor !== null && amountMinor > 0 && categoryId !== '';

  const assign = useMutation({
    mutationFn: (next: BudgetAmount | null) =>
      assignBudget(categoryId, {
        currency: view.currency,
        month: view.month,
        scope,
        amount: next,
      }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['budgets'] });
      onDone();
    },
  });

  const scopes: { value: BudgetScope; label: string }[] = [
    { value: 'year', label: `All of ${String(year)}` },
    // In January this is the same thing as the whole year.
    ...(isJanuary ? [] : [{ value: 'month' as const, label: `From ${formatMonth(view.month)}` }]),
    { value: 'next-year', label: `From ${formatMonth(toMonth(year + 1, 1))}` },
  ];

  return (
    <form
      className="budget-form"
      onSubmit={(event) => {
        event.preventDefault();
        if (isValid) assign.mutate({ period, amountMinor });
      }}
    >
      <div className="form__row">
        {!setting && (
          <label className="field">
            <span className="label">category</span>
            <select
              value={categoryId}
              onChange={(event) => setCategoryId(event.target.value)}
              required
            >
              <option value="">choose…</option>
              {categories.map((category) => (
                <option key={category.id} value={category.id}>
                  {category.name}
                </option>
              ))}
            </select>
          </label>
        )}

        <label className="field field--narrow">
          <span className="label">amount ({view.currency})</span>
          <input
            value={amount}
            onChange={(event) => setAmount(event.target.value)}
            inputMode="decimal"
            required
          />
        </label>

        <label className="field field--narrow">
          <span className="label">every</span>
          <select
            value={period}
            onChange={(event) => setPeriod(event.target.value as BudgetPeriod)}
          >
            <option value="monthly">month</option>
            <option value="annual">year</option>
          </select>
        </label>

        <label className="field">
          <span className="label">applies</span>
          <select value={scope} onChange={(event) => setScope(event.target.value as BudgetScope)}>
            {scopes.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </label>
      </div>

      <p className="dim form__hint budget-form__hint">
        {period === 'monthly'
          ? 'Adds this much each month. What is left carries forward, and overspending has to be earned back.'
          : 'The full amount is there from the start, and spending draws it down.'}
        {amountMinor !== null && amountMinor > 0 && (
          <>
            {' '}
            Same total as{' '}
            {period === 'monthly'
              ? `${formatMoney(amountMinor * 12, view.currency)} a year.`
              : `${formatMoney(Math.round(amountMinor / 12), view.currency)} a month.`}
          </>
        )}
      </p>

      <div className="form__actions">
        <button type="submit" className="button" disabled={!isValid || assign.isPending}>
          {assign.isPending && <Spinner label="Saving the budget" />}
          save
        </button>
        {setting ? (
          <button
            type="button"
            className="button button--ghost"
            disabled={assign.isPending}
            onClick={() => {
              const when = scopes.find((option) => option.value === scope)?.label ?? '';
              if (confirm(`Stop the ${setting.categoryName} budget? Applies: ${when}.`)) {
                assign.mutate(null);
              }
            }}
          >
            stop budget
          </button>
        ) : (
          <button type="button" className="button button--ghost" onClick={onDone}>
            cancel
          </button>
        )}
        {amount !== '' && amountMinor === null && (
          <span className="error">That amount is not a number</span>
        )}
        {assign.isError && <span className="error">{assign.error.message}</span>}
      </div>
    </form>
  );
}

function describeAmount(amount: BudgetAmount, currency: string): string {
  return `${formatMoney(amount.amountMinor, currency)} a ${amount.period === 'monthly' ? 'month' : 'year'}`;
}
