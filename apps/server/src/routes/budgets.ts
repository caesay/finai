import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { assignBudget } from '../budgets/assign.js';
import { badRequest, notFound } from '../lib/errors.js';

const monthSchema = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Expected a month like 2026-08');

const querySchema = z.object({ month: monthSchema });
const paramsSchema = z.object({ categoryId: z.string().uuid() });

const assignmentSchema = z.object({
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
    const { month } = querySchema.parse(request.query);
    return app.repositories.budgets.month(month);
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

    await assignBudget(app.repositories, categoryId, input, 'user');
    return app.repositories.budgets.month(input.month);
  });
}
