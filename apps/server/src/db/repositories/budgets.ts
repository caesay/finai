import {
  type BudgetAssignmentInput,
  type BudgetMonth,
  type BudgetPeriod,
  HOME_CURRENCY,
} from '@finai/shared';
import { and, eq, gte, isNotNull, isNull, lt, lte, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/sqlite-core';

import { amountIn, type Assignment, monthOf, yearOf } from '../../budgets/schedule.js';
import { buildBudgetMonth, type CategoryActivity } from '../../budgets/view.js';
import type { Db } from '../client.js';
import { accounts, budgetAssignments, postings } from '../schema.js';
import { CategoryRepository } from './categories.js';
import { homeAmount } from './exchange-rates.js';

/** The account's side of a transaction, which is where the date and currency are. */
const statement = alias(postings, 'statement');

export class BudgetRepository {
  private readonly categories: CategoryRepository;

  constructor(private readonly db: Db) {
    this.categories = new CategoryRepository(db);
  }

  async month(month: string): Promise<BudgetMonth> {
    const [categories, assignments, activity] = await Promise.all([
      this.categories.list(),
      this.assignments(),
      this.activity(yearOf(month)),
    ]);

    return buildBudgetMonth({
      month,
      categories,
      assignments,
      activity,
    });
  }

  /**
   * Sets, changes or stops a budget.
   *
   * The new amount replaces whatever the target year had scheduled from its
   * start month on. Later years keep the changes scheduled for them. When the
   * target year is already over, the year after it is pinned to what it had, so
   * correcting last year does not quietly change this one.
   */
  async assign(
    categoryId: string,
    input: BudgetAssignmentInput,
    currentYear = new Date().getFullYear(),
  ): Promise<void> {
    const { amount } = input;
    const year = yearOf(input.month) + (input.scope === 'next-year' ? 1 : 0);
    const effectiveMonth = input.scope === 'month' ? input.month : monthOf(year, 1);
    const followingJanuary = monthOf(year + 1, 1);

    const existing = (await this.assignments()).get(categoryId) ?? [];
    const isLastWord = !existing.some((row) => row.effectiveMonth === followingJanuary);
    const pinned =
      year < currentYear && existing.length > 0 && isLastWord
        ? amountIn(existing, followingJanuary)
        : undefined;

    const updatedAt = new Date().toISOString();
    const key = { categoryId, currency: HOME_CURRENCY, updatedAt };

    this.db.transaction((tx) => {
      tx.delete(budgetAssignments)
        .where(
          and(
            eq(budgetAssignments.categoryId, categoryId),
            eq(budgetAssignments.currency, HOME_CURRENCY),
            gte(budgetAssignments.effectiveMonth, effectiveMonth),
            lt(budgetAssignments.effectiveMonth, followingJanuary),
          ),
        )
        .run();

      const earlier = existing.filter((row) => row.effectiveMonth < effectiveMonth);
      // Stopping a budget that was not running needs no row to say so.
      if (amount !== null || amountIn(earlier, effectiveMonth) !== null) {
        tx.insert(budgetAssignments)
          .values({
            ...key,
            effectiveMonth,
            period: amount?.period ?? 'monthly',
            amountMinor: amount?.amountMinor ?? null,
          })
          .run();
      }

      if (pinned !== undefined) {
        tx.insert(budgetAssignments)
          .values({
            ...key,
            effectiveMonth: followingJanuary,
            period: pinned?.period ?? 'monthly',
            amountMinor: pinned?.amountMinor ?? null,
          })
          .run();
      }
    });
  }

  /** True when a category has, or is due to have, a budget. */
  async hasBudget(categoryId: string): Promise<boolean> {
    const rows = await this.db
      .select({ categoryId: budgetAssignments.categoryId })
      .from(budgetAssignments)
      .where(
        and(eq(budgetAssignments.categoryId, categoryId), isNotNull(budgetAssignments.amountMinor)),
      )
      .limit(1);
    return rows.length > 0;
  }

  private async assignments(): Promise<Map<string, Assignment[]>> {
    const rows = await this.db
      .select()
      .from(budgetAssignments)
      .where(eq(budgetAssignments.currency, HOME_CURRENCY));

    const byCategory = new Map<string, Assignment[]>();
    for (const row of rows) {
      const list = byCategory.get(row.categoryId) ?? [];
      list.push({
        effectiveMonth: row.effectiveMonth,
        period: row.period as BudgetPeriod,
        amountMinor: row.amountMinor,
      });
      byCategory.set(row.categoryId, list);
    }
    return byCategory;
  }

  /**
   * Category postings by month, in the home currency. Money out of an account is
   * positive on these. One whose exchange rate is unknown is only counted.
   */
  private async activity(year: number): Promise<CategoryActivity[]> {
    const month = sql<string>`substr(${statement.postedAt}, 1, 7)`;
    const amount = homeAmount(postings.amountMinor, accounts.currency, statement.postedAt);

    return this.db
      .select({
        month,
        categoryId: postings.categoryId,
        outMinor: sql<number>`coalesce(sum(max(${amount}, 0)), 0)`,
        inMinor: sql<number>`coalesce(sum(max(-${amount}, 0)), 0)`,
        unconvertedCount: sql<number>`sum(${amount} is null)`,
      })
      .from(postings)
      .innerJoin(
        statement,
        and(eq(statement.transactionId, postings.transactionId), isNotNull(statement.accountId)),
      )
      .innerJoin(accounts, eq(accounts.id, statement.accountId))
      .where(
        and(
          isNull(postings.accountId),
          gte(month, monthOf(year, 1)),
          lte(month, monthOf(year, 12)),
        ),
      )
      .groupBy(month, postings.categoryId);
  }
}
