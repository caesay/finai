import type { BudgetAssignmentInput, BudgetMonth, BudgetPeriod } from '@finai/shared';
import { and, eq, gte, isNotNull, isNull, lt, lte, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/sqlite-core';

import { amountIn, type Assignment, monthOf, yearOf } from '../../budgets/schedule.js';
import { buildBudgetMonth, type CategoryActivity } from '../../budgets/view.js';
import type { Db } from '../client.js';
import { accounts, budgetAssignments, postings } from '../schema.js';
import { CategoryRepository } from './categories.js';

/** The account's side of a transaction, which is where the date and currency are. */
const statement = alias(postings, 'statement');

/** Shown when there are no accounts to take a currency from. */
const DEFAULT_CURRENCY = 'GBP';

export class BudgetRepository {
  private readonly categories: CategoryRepository;

  constructor(private readonly db: Db) {
    this.categories = new CategoryRepository(db);
  }

  /** Without a currency, the one most accounts are held in. */
  async month(month: string, currency?: string): Promise<BudgetMonth> {
    const currencies = await this.currencies();
    const chosen = currency ?? currencies[0] ?? DEFAULT_CURRENCY;

    const [categories, assignments, activity] = await Promise.all([
      this.categories.list(),
      this.assignments(chosen),
      this.activity(yearOf(month), chosen),
    ]);

    return buildBudgetMonth({
      month,
      currency: chosen,
      currencies,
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
    const { currency, amount } = input;
    const year = yearOf(input.month) + (input.scope === 'next-year' ? 1 : 0);
    const effectiveMonth = input.scope === 'month' ? input.month : monthOf(year, 1);
    const followingJanuary = monthOf(year + 1, 1);

    const existing = (await this.assignments(currency)).get(categoryId) ?? [];
    const isLastWord = !existing.some((row) => row.effectiveMonth === followingJanuary);
    const pinned =
      year < currentYear && existing.length > 0 && isLastWord
        ? amountIn(existing, followingJanuary)
        : undefined;

    const updatedAt = new Date().toISOString();
    const key = { categoryId, currency, updatedAt };

    this.db.transaction((tx) => {
      tx.delete(budgetAssignments)
        .where(
          and(
            eq(budgetAssignments.categoryId, categoryId),
            eq(budgetAssignments.currency, currency),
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

  /** True when a category has, or is due to have, a budget in any currency. */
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

  private async currencies(): Promise<string[]> {
    const rows = await this.db
      .select({ currency: accounts.currency })
      .from(accounts)
      .groupBy(accounts.currency)
      .orderBy(sql`count(*) desc`, accounts.currency);
    return rows.map((row) => row.currency);
  }

  private async assignments(currency: string): Promise<Map<string, Assignment[]>> {
    const rows = await this.db
      .select()
      .from(budgetAssignments)
      .where(eq(budgetAssignments.currency, currency));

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

  /** Category postings by month. Money out of an account is positive on these. */
  private async activity(year: number, currency: string): Promise<CategoryActivity[]> {
    const month = sql<string>`substr(${statement.postedAt}, 1, 7)`;

    return this.db
      .select({
        month,
        categoryId: postings.categoryId,
        outMinor: sql<number>`sum(max(${postings.amountMinor}, 0))`,
        inMinor: sql<number>`sum(max(-${postings.amountMinor}, 0))`,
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
          eq(accounts.currency, currency),
          gte(month, monthOf(year, 1)),
          lte(month, monthOf(year, 12)),
        ),
      )
      .groupBy(month, postings.categoryId);
  }
}
