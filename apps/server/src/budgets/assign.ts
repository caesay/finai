import {
  type AuditActor,
  type BudgetAmount,
  type BudgetAssignmentInput,
  HOME_CURRENCY,
} from '@finai/shared';

import type { Repositories } from '../db/repositories/index.js';

/** A budget that cannot be set. Fastify answers it with a 400. */
export class BudgetError extends Error {
  readonly statusCode = 400;
}

/** Sets, changes or stops a category's budget, for the Budgets page and the chat alike. */
export async function assignBudget(
  { categories, budgets, audit }: Repositories,
  categoryId: string,
  input: BudgetAssignmentInput,
  actor: AuditActor,
): Promise<void> {
  const category = await categories.get(categoryId);
  if (!category) throw new BudgetError(`No category with id ${categoryId}`);
  if (category.kind === 'income') {
    throw new BudgetError(`${category.name} is an income category, so it cannot be budgeted`);
  }

  await budgets.assign(categoryId, input);
  await audit.record({
    actor,
    entity: 'budget',
    entityId: categoryId,
    action: input.amount === null ? 'delete' : 'update',
    summary: `${describeChange(category.name, input.amount)} ${describeScope(input)}`,
  });
}

function describeChange(name: string, amount: BudgetAmount | null): string {
  if (amount === null) return `Stopped the ${name} budget`;
  const figure = (amount.amountMinor / 100).toFixed(2);
  return `Set the ${name} budget to ${figure} ${HOME_CURRENCY} ${amount.period === 'monthly' ? 'a month' : 'a year'}`;
}

function describeScope({ scope, month }: BudgetAssignmentInput): string {
  const year = Number(month.slice(0, 4));
  if (scope === 'year') return `for the whole of ${String(year)}`;
  return scope === 'month' ? `from ${month}` : `from January ${String(year + 1)}`;
}
