import type { BudgetAmount, BudgetPeriod } from '@finai/shared';

/**
 * One row of `budget_assignments`: what the budget is from this month onwards,
 * until a later row says otherwise.
 */
export interface Assignment {
  /** YYYY-MM. */
  effectiveMonth: string;
  period: BudgetPeriod;
  /** null means the budget stops here. */
  amountMinor: number | null;
}

export function yearOf(month: string): number {
  return Number(month.slice(0, 4));
}

/** 1 for January. */
export function monthNumber(month: string): number {
  return Number(month.slice(5, 7));
}

export function monthOf(year: number, number: number): string {
  return `${String(year).padStart(4, '0')}-${String(number).padStart(2, '0')}`;
}

/** The budget in force in a month, or null when there is none. */
export function amountIn(assignments: Assignment[], month: string): BudgetAmount | null {
  let latest: Assignment | null = null;
  for (const assignment of assignments) {
    if (assignment.effectiveMonth > month) continue;
    if (latest === null || assignment.effectiveMonth > latest.effectiveMonth) latest = assignment;
  }

  if (latest === null || latest.amountMinor === null) return null;
  return { period: latest.period, amountMinor: latest.amountMinor };
}

export interface BudgetToDate {
  /** First month of this year's run. Spending before it is not the budget's. */
  startMonth: string;
  /** Made available from the start of the run up to and including the month. */
  budgetedMinor: number;
  /** The same, with annual budgets spread evenly over the months they cover. */
  plannedMinor: number;
}

/**
 * What a budget has made available by a given month.
 *
 * Every year starts from nothing. Within it, a monthly budget adds its amount
 * each month, so what is not spent carries forward and what is overspent has to
 * be earned back. An annual budget is the total for the year and is all there
 * from its first month.
 *
 * A year that switches from annual to monthly keeps an even share of the annual
 * amount for the months it covered. One that switches the other way simply has
 * the new annual total.
 */
export function budgetToDate(assignments: Assignment[], month: string): BudgetToDate | null {
  const current = amountIn(assignments, month);
  if (!current) return null;

  const year = yearOf(month);
  const last = monthNumber(month);

  let first = last;
  while (first > 1 && amountIn(assignments, monthOf(year, first - 1)) !== null) first -= 1;

  const monthsCovered = 12 - first + 1;
  const spread = (annualMinor: number, months: number): number =>
    Math.round((annualMinor * months) / monthsCovered);

  let accrued = 0;
  for (let number = first; number <= last; number += 1) {
    const amount = amountIn(assignments, monthOf(year, number));
    if (!amount) continue;

    const elapsed = number - first + 1;
    accrued +=
      amount.period === 'monthly'
        ? amount.amountMinor
        : spread(amount.amountMinor, elapsed) - spread(amount.amountMinor, elapsed - 1);
  }

  const isAnnual = current.period === 'annual';
  return {
    startMonth: monthOf(year, first),
    budgetedMinor: isAnnual ? current.amountMinor : accrued,
    plannedMinor: isAnnual ? spread(current.amountMinor, last - first + 1) : accrued,
  };
}

/** What the budget comes to by the time it stops or the year ends. */
export function yearTotal(assignments: Assignment[], month: string): number {
  const year = yearOf(month);
  let last = monthNumber(month);
  while (last < 12 && amountIn(assignments, monthOf(year, last + 1)) !== null) last += 1;

  return budgetToDate(assignments, monthOf(year, last))?.budgetedMinor ?? 0;
}

/** The first change after a month that alters what is in force. */
export function nextChange(
  assignments: Assignment[],
  month: string,
): { month: string; amount: BudgetAmount | null } | null {
  const current = amountIn(assignments, month);

  const later = assignments
    .filter((assignment) => assignment.effectiveMonth > month)
    .sort((a, b) => a.effectiveMonth.localeCompare(b.effectiveMonth));

  for (const { effectiveMonth } of later) {
    const amount = amountIn(assignments, effectiveMonth);
    if (amount?.period !== current?.period || amount?.amountMinor !== current?.amountMinor) {
      return { month: effectiveMonth, amount };
    }
  }

  return null;
}
