import type { BudgetLine, BudgetMonth, BudgetPeriod, UnbudgetedLine } from '@finai/shared';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';

import { getBudgets } from '../api/budgets.js';
import { BudgetDialog } from '../components/BudgetDialog.js';
import { PageHeader } from '../components/Shell.js';
import { LoadingLine, Spinner } from '../components/Spinner.js';
import { formatMoney } from '../lib/money.js';
import {
  currentMonth,
  formatMonth,
  isMonth,
  lastDayOf,
  monthName,
  monthNumber,
  shiftMonth,
  toMonth,
  yearOf,
} from '../lib/month.js';

/**
 * One month of budgets and everything spent in it. The month lives in the URL,
 * so a particular one can be linked to.
 */
export function BudgetsPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const [isConfiguring, setConfiguring] = useState(false);

  const requested = searchParams.get('month');
  const month = isMonth(requested) ? requested : currentMonth();
  const currency = searchParams.get('currency') ?? undefined;

  const budgets = useQuery({
    queryKey: ['budgets', month, currency],
    queryFn: () => getBudgets(month, currency),
    // Stepping through months would otherwise blank the page each time.
    placeholderData: keepPreviousData,
  });

  function updateParam(key: string, value: string) {
    const next = new URLSearchParams(searchParams);
    next.set(key, value);
    setSearchParams(next, { replace: true });
  }

  const view = budgets.data;

  return (
    <>
      <PageHeader
        title="Budgets"
        description="What each category had to spend, and everything spent in the month."
        actions={
          <button
            type="button"
            className="button"
            disabled={!view || budgets.isPlaceholderData}
            onClick={() => setConfiguring(true)}
          >
            configure
          </button>
        }
      />

      <div className="filters">
        <MonthPicker month={month} onChange={(next) => updateParam('month', next)} />

        {view && view.currencies.length > 1 && (
          <select
            aria-label="Currency"
            value={view.currency}
            onChange={(event) => updateParam('currency', event.target.value)}
          >
            {view.currencies.map((option) => (
              <option key={option} value={option}>
                {option}
              </option>
            ))}
          </select>
        )}

        {budgets.isFetching && !budgets.isPending && <Spinner label="Refreshing budgets" />}
      </div>

      {budgets.isPending && <LoadingLine>Loading budgets…</LoadingLine>}
      {budgets.isError && <p className="error">{budgets.error.message}</p>}

      {view && (
        <>
          <Summary view={view} />
          <BudgetTable view={view} />
        </>
      )}

      {view && isConfiguring && !budgets.isPlaceholderData && (
        <BudgetDialog view={view} onClose={() => setConfiguring(false)} />
      )}
    </>
  );
}

function MonthPicker({ month, onChange }: { month: string; onChange: (month: string) => void }) {
  const year = yearOf(month);
  const thisYear = yearOf(currentMonth());

  // Always includes the year being shown, however far the arrows have gone.
  const from = Math.min(year, thisYear - 5);
  const to = Math.max(year, thisYear + 1);
  const years = Array.from({ length: to - from + 1 }, (_, index) => to - index);

  return (
    <div className="month-picker">
      <button
        type="button"
        className="button button--ghost"
        onClick={() => onChange(shiftMonth(month, -1))}
      >
        prev
      </button>
      <select
        aria-label="Month"
        value={monthNumber(month)}
        onChange={(event) => onChange(toMonth(year, Number(event.target.value)))}
      >
        {Array.from({ length: 12 }, (_, index) => (
          <option key={index + 1} value={index + 1}>
            {monthName(index + 1)}
          </option>
        ))}
      </select>
      <select
        aria-label="Year"
        value={year}
        onChange={(event) => onChange(toMonth(Number(event.target.value), monthNumber(month)))}
      >
        {years.map((option) => (
          <option key={option} value={option}>
            {option}
          </option>
        ))}
      </select>
      <button
        type="button"
        className="button button--ghost"
        onClick={() => onChange(shiftMonth(month, 1))}
      >
        next
      </button>
      {month !== currentMonth() && (
        <button
          type="button"
          className="button button--ghost"
          onClick={() => onChange(currentMonth())}
        >
          this month
        </button>
      )}
    </div>
  );
}

function Summary({ view }: { view: BudgetMonth }) {
  const money = (amountMinor: number) => formatMoney(amountMinor, view.currency);
  const unplannedMinor = view.incomeToDateMinor - view.plannedToDateMinor;
  const isOvercommitted = unplannedMinor < 0;
  const year = yearOf(view.month);

  return (
    <div className="stat-grid">
      <div className="stat">
        <span className="label">spent this month</span>
        <span className="stat__value mono">{money(view.spentMinor)}</span>
        <span className="stat__hint">{money(view.other.spentMinor)} of it not budgeted</span>
      </div>
      <div className="stat">
        <span className="label">income so far</span>
        <span className="stat__value mono">{money(view.incomeToDateMinor)}</span>
        <span className="stat__hint">since January {year}</span>
      </div>
      <div className="stat">
        <span className="label">budgeted so far</span>
        <span className="stat__value mono">{money(view.plannedToDateMinor)}</span>
        <span className="stat__hint">yearly budgets counted a month at a time</span>
      </div>
      <div className="stat">
        <span className="label">{isOvercommitted ? 'over-budgeted' : 'left to budget'}</span>
        <span className={`stat__value mono ${isOvercommitted ? 'amount--negative' : ''}`}>
          {money(Math.abs(unplannedMinor))}
        </span>
        <span className="stat__hint">
          {isOvercommitted
            ? 'you have budgeted more than has come in this year'
            : 'income so far, less budgeted so far'}
        </span>
      </div>
    </div>
  );
}

function BudgetTable({ view }: { view: BudgetMonth }) {
  const [isOtherOpen, setOtherOpen] = useState(false);
  const money = (amountMinor: number) => formatMoney(amountMinor, view.currency);

  const groups: { period: BudgetPeriod; title: string }[] = [
    { period: 'monthly', title: 'Monthly' },
    { period: 'annual', title: 'Yearly' },
  ];

  return (
    <div className="table-wrap">
      <table className="table budget-table">
        <thead>
          <tr>
            <th>Category</th>
            <th className="th--number">Budget</th>
            <th className="th--number">To spend</th>
            <th className="th--number">Spent</th>
            <th className="th--number">Available</th>
            <th aria-label="Used" />
          </tr>
        </thead>

        {groups.map(({ period, title }) => {
          const lines = view.lines.filter((line) => line.period === period);
          if (lines.length === 0) return null;

          return (
            <tbody key={period}>
              <tr className="budget-table__group">
                <th colSpan={6} scope="rowgroup">
                  {title}
                </th>
              </tr>
              {lines.map((line) => (
                <BudgetRow key={line.categoryId} line={line} view={view} />
              ))}
            </tbody>
          );
        })}

        <tbody>
          <tr className="budget-table__group">
            <th colSpan={6} scope="rowgroup">
              Not budgeted
            </th>
          </tr>
          <tr>
            <td>
              <button
                type="button"
                className="disclosure"
                aria-expanded={isOtherOpen}
                disabled={view.other.categories.length === 0}
                onClick={() => setOtherOpen((open) => !open)}
              >
                <span className="disclosure__mark mono" aria-hidden>
                  {isOtherOpen ? '−' : '+'}
                </span>
                Other
              </button>
            </td>
            <td />
            <td />
            <td className="td--number mono">{money(view.other.spentMinor)}</td>
            <td />
            <td />
          </tr>
          {isOtherOpen &&
            view.other.categories.map((line) => (
              <tr key={line.categoryId ?? 'uncategorized'}>
                <td className="budget-table__nested">
                  <CategoryLink line={line} month={view.month} />
                </td>
                <td />
                <td />
                <td className="td--number mono dim">{money(line.spentMinor)}</td>
                <td />
                <td />
              </tr>
            ))}
        </tbody>

        <tfoot>
          <tr>
            <td>Total spent in {formatMonth(view.month)}</td>
            <td />
            <td />
            <td className="td--number mono">{money(view.spentMinor)}</td>
            <td />
            <td />
          </tr>
        </tfoot>
      </table>
    </div>
  );
}

function BudgetRow({ line, view }: { line: BudgetLine; view: BudgetMonth }) {
  const money = (amountMinor: number) => formatMoney(amountMinor, view.currency);
  const isOver = line.availableMinor < 0;

  // A monthly budget is about this month's money; an annual one about how much
  // of the year's is gone.
  const [usedMinor, outOfMinor] =
    line.period === 'monthly'
      ? [line.spentMinor, line.startingMinor]
      : [line.spentToDateMinor, line.budgetedToDateMinor];

  return (
    <tr>
      <td>
        <CategoryLink line={line} month={view.month} />
      </td>
      <td className="td--number">
        <div className="cell-stack">
          <span className="mono">
            {money(line.amountMinor)}
            <span className="dim">{line.period === 'monthly' ? ' / mo' : ' / yr'}</span>
          </span>
          {line.period === 'monthly' && (
            <span className="dim cell-note mono">{money(line.yearMinor)} / yr</span>
          )}
        </div>
      </td>
      <td className={`td--number mono ${line.startingMinor < 0 ? 'amount--negative' : ''}`}>
        {money(line.startingMinor)}
      </td>
      <td className="td--number mono">{money(line.spentMinor)}</td>
      <td className={`td--number mono ${isOver ? 'amount--negative' : 'amount--positive'}`}>
        <div className="cell-stack">
          <span>{money(line.availableMinor)}</span>
          {isOver && <span className="cell-note">over budget</span>}
        </div>
      </td>
      <td className="budget-table__meter">
        <Meter usedMinor={usedMinor} outOfMinor={outOfMinor} isOver={isOver} />
      </td>
    </tr>
  );
}

function Meter({
  usedMinor,
  outOfMinor,
  isOver,
}: {
  usedMinor: number;
  outOfMinor: number;
  isOver: boolean;
}) {
  const share = isOver ? 1 : outOfMinor <= 0 ? 0 : Math.min(1, Math.max(0, usedMinor / outOfMinor));
  const percent = Math.round(share * 100);

  return (
    <div
      className={`meter${isOver ? ' meter--over' : ''}`}
      role="meter"
      aria-label="Used"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={percent}
    >
      <span className="meter__fill" style={{ width: `${String(percent)}%` }} />
    </div>
  );
}

/** Opens the transactions behind a figure. */
function CategoryLink({
  line,
  month,
}: {
  line: Pick<UnbudgetedLine, 'categoryId' | 'categoryName' | 'categoryColor'>;
  month: string;
}) {
  const params = new URLSearchParams({ from: `${month}-01`, to: lastDayOf(month) });
  if (line.categoryId) params.set('categoryId', line.categoryId);
  else params.set('uncategorized', 'true');

  return (
    <Link className="budget-link" to={`/transactions?${params.toString()}`}>
      <span
        className="swatch"
        style={{ background: line.categoryColor ?? 'var(--fg-faint)' }}
        aria-hidden
      />
      {line.categoryName ?? 'Uncategorized'}
    </Link>
  );
}
