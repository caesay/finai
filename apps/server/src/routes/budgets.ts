import type { BudgetAmount, BudgetAssignmentInput } from '@finai/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { badRequest, notFound } from '../lib/errors.js';

const monthSchema = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Expected a month like 2026-08');
const currencySchema = z.string().trim().length(3).toUpperCase();

const querySchema = z.object({ month: monthSchema, currency: currencySchema.optional() });
const paramsSchema = z.object({ categoryId: z.string().uuid() });

const assignmentSchema = z.object({
  currency: currencySchema,
  month: monthSchema,
  scope: z.enum(['year', 'month', 'next-year']),
  amount: z
    .object({
      period: z.enum(['monthly', 'annual']),
      amountMinor: z.number().int().positive(),
    })
    .nullable(),
});

export async function budgetRoutes(app: FastifyInstance): Promise<void> {
  app.get('/budgets', async (request) => {
    const { month, currency } = querySchema.parse(request.query);
    return app.repositories.budgets.month(month, currency);
  });

  /** Sets or stops a category's budget, and returns the month it was changed from. */
  app.put('/budgets/:categoryId', async (request, reply) => {
    const { categoryId } = paramsSchema.parse(request.params);
    const parsed = assignmentSchema.safeParse(request.body);
    if (!parsed.success) {
      return badRequest(reply, parsed.error.issues[0]?.message ?? 'That budget is not valid');
    }
    const input = parsed.data;

    const category = await app.repositories.categories.get(categoryId);
    if (!category) return notFound(reply, 'Category not found');
    if (category.kind === 'income') {
      return badRequest(reply, `${category.name} is an income category, so it cannot be budgeted`);
    }

    await app.repositories.budgets.assign(categoryId, input);
    await app.repositories.audit.record({
      actor: 'user',
      entity: 'budget',
      entityId: categoryId,
      action: input.amount === null ? 'delete' : 'update',
      summary: `${describeChange(category.name, input.amount, input.currency)} ${describeScope(input)}`,
    });

    return app.repositories.budgets.month(input.month, input.currency);
  });
}

function describeChange(name: string, amount: BudgetAmount | null, currency: string): string {
  if (amount === null) return `Stopped the ${name} budget`;
  const figure = (amount.amountMinor / 100).toFixed(2);
  return `Set the ${name} budget to ${figure} ${currency} ${amount.period === 'monthly' ? 'a month' : 'a year'}`;
}

function describeScope({ scope, month }: BudgetAssignmentInput): string {
  const year = Number(month.slice(0, 4));
  if (scope === 'year') return `for the whole of ${String(year)}`;
  return scope === 'month' ? `from ${month}` : `from January ${String(year + 1)}`;
}
