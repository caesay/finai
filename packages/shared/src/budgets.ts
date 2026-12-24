/**
 * Budget contracts.
 *
 * A budget belongs to a category, in HOME_CURRENCY, and spending in any other
 * currency counts at the rate of its day. Every budget starts from
 * nothing on 1 January. A monthly one adds its amount at the start of each
 * month and an annual one adds all of it in January, so £100 a month and £1,200
 * a year come to the same total but run out at different speeds.
 */

export type BudgetPeriod = 'monthly' | 'annual';

export interface BudgetAmount {
  period: BudgetPeriod;
  /** Per month or per year, depending on the period. Always positive. */
  amountMinor: number;
}

/**
 * When a change takes effect, relative to the month it is made from: over that
 * whole year, from that month on, or from the following January.
 */
export type BudgetScope = 'year' | 'month' | 'next-year';

export interface BudgetAssignmentInput {
  /** YYYY-MM. */
  month: string;
  scope: BudgetScope;
  /** null stops the budget. */
  amount: BudgetAmount | null;
}

/** One budget, as it stands in the month being looked at. */
export interface BudgetLine extends BudgetAmount {
  categoryId: string;
  categoryName: string;
  categoryColor: string;
  /** What the budget comes to over the whole year. */
  yearMinor: number;
  /** Made available since January, this month's share included. */
  budgetedToDateMinor: number;
  spentToDateMinor: number;
  /** What there was to spend this month, after what earlier months left or overspent. */
  startingMinor: number;
  /** Spent this month. Positive is money out; a refund can take it below zero. */
  spentMinor: number;
  /** Negative when over budget. */
  availableMinor: number;
}

/** Spending in a category that has no budget. */
export interface UnbudgetedLine {
  /** null is spending that has no category. */
  categoryId: string | null;
  categoryName: string | null;
  categoryColor: string | null;
  spentMinor: number;
}

/** What the configure dialog edits. */
export interface BudgetSetting {
  categoryId: string;
  categoryName: string;
  categoryColor: string;
  /** null when the budget only starts later. */
  current: BudgetAmount | null;
  /** The next change already scheduled after the month being looked at. */
  next: { month: string; amount: BudgetAmount | null } | null;
}

export interface BudgetMonth {
  /** YYYY-MM. */
  month: string;
  /** Foreign postings this year left out because their exchange rate is not known yet. */
  unconvertedCount: number;
  lines: BudgetLine[];
  /** Everything spent this month that no budget covers. */
  other: { spentMinor: number; categories: UnbudgetedLine[] };
  /** All spending this month: the budgets plus everything else. */
  spentMinor: number;
  /** Income since January. */
  incomeToDateMinor: number;
  /**
   * Budgeted since January, for comparing with income. Annual budgets are
   * counted a month at a time here, or every January would look overcommitted.
   */
  plannedToDateMinor: number;
  settings: BudgetSetting[];
}
