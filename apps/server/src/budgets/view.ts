import type {
  BudgetLine,
  BudgetMonth,
  BudgetSetting,
  Category,
  UnbudgetedLine,
} from '@finai/shared';

import {
  amountIn,
  type Assignment,
  budgetToDate,
  monthOf,
  nextChange,
  yearOf,
  yearTotal,
} from './schedule.js';

/** What moved through one category in one month. Neither figure is negative. */
export interface CategoryActivity {
  /** YYYY-MM. */
  month: string;
  categoryId: string | null;
  outMinor: number;
  inMinor: number;
  /** Postings left out of both, for want of an exchange rate. */
  unconvertedCount: number;
}

export interface BudgetViewInput {
  month: string;
  categories: Category[];
  assignments: Map<string, Assignment[]>;
  /** The whole of the month's year. */
  activity: CategoryActivity[];
}

/**
 * One month of budgets, and everything spent in it.
 *
 * Every expense lands on exactly one line — its category's budget, or "other" —
 * so the page always adds up to what was actually spent. Transfers never get
 * this far: they have no category postings to count.
 */
export function buildBudgetMonth(input: BudgetViewInput): BudgetMonth {
  const { month, categories, assignments } = input;
  const january = monthOf(yearOf(month), 1);
  const activity = input.activity.filter((row) => row.month >= january && row.month <= month);

  /** A refund counts against what its category spent, rather than as income. */
  const spent = (categoryId: string, from: string, to: string): number =>
    activity
      .filter((row) => row.categoryId === categoryId && row.month >= from && row.month <= to)
      .reduce((total, row) => total + row.outMinor - row.inMinor, 0);

  const lines: BudgetLine[] = [];
  const unbudgeted: UnbudgetedLine[] = [];
  const settings: BudgetSetting[] = [];
  let plannedToDateMinor = 0;
  let incomeToDateMinor = 0;

  for (const category of categories) {
    if (category.kind === 'income') {
      incomeToDateMinor -= spent(category.id, january, month);
      continue;
    }

    const label = {
      categoryId: category.id,
      categoryName: category.name,
      categoryColor: category.color,
    };
    const schedule = assignments.get(category.id) ?? [];
    const current = amountIn(schedule, month);
    const next = nextChange(schedule, month);
    if (current || next) settings.push({ ...label, current, next });

    const spentMinor = spent(category.id, month, month);
    const toDate = budgetToDate(schedule, month);

    if (!current || !toDate) {
      if (spentMinor !== 0) unbudgeted.push({ ...label, spentMinor });
      continue;
    }

    const spentToDateMinor = spent(category.id, toDate.startMonth, month);
    const availableMinor = toDate.budgetedMinor - spentToDateMinor;
    plannedToDateMinor += toDate.plannedMinor;

    lines.push({
      ...label,
      ...current,
      yearMinor: yearTotal(schedule, month),
      budgetedToDateMinor: toDate.budgetedMinor,
      spentToDateMinor,
      startingMinor: availableMinor + spentMinor,
      spentMinor,
      availableMinor,
    });
  }

  // With no category to say which it is, the direction has to: money in is
  // income and money out is spending.
  const uncategorized = activity.filter((row) => row.categoryId === null);
  incomeToDateMinor += uncategorized.reduce((total, row) => total + row.inMinor, 0);

  const uncategorizedSpent = uncategorized
    .filter((row) => row.month === month)
    .reduce((total, row) => total + row.outMinor, 0);
  if (uncategorizedSpent !== 0) {
    unbudgeted.push({
      categoryId: null,
      categoryName: null,
      categoryColor: null,
      spentMinor: uncategorizedSpent,
    });
  }

  unbudgeted.sort((a, b) => b.spentMinor - a.spentMinor);
  const otherMinor = unbudgeted.reduce((total, line) => total + line.spentMinor, 0);

  return {
    month,
    unconvertedCount: activity.reduce((total, row) => total + row.unconvertedCount, 0),
    lines,
    other: { spentMinor: otherMinor, categories: unbudgeted },
    spentMinor: lines.reduce((total, line) => total + line.spentMinor, otherMinor),
    incomeToDateMinor,
    plannedToDateMinor,
    settings,
  };
}
