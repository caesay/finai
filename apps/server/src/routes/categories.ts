import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { fail, notFound } from '../lib/errors.js';

const categoryInputSchema = z.object({
  name: z.string().trim().min(1).max(60),
  color: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/, 'Colour must be a hex value like #22d3ee')
    .optional(),
  kind: z.enum(['expense', 'income']).optional(),
});

const idParams = z.object({ id: z.string().uuid() });

export async function categoryRoutes(app: FastifyInstance): Promise<void> {
  app.get('/categories', async () => app.repositories.categories.list());

  app.post('/categories', async (request, reply) => {
    const input = categoryInputSchema.parse(request.body);

    const existing = await app.repositories.categories.list();
    if (existing.some((category) => category.name.toLowerCase() === input.name.toLowerCase())) {
      return fail(reply, 409, 'category_exists', `A category named "${input.name}" already exists`);
    }

    const category = await app.repositories.categories.create(input);
    await app.repositories.audit.record({
      actor: 'user',
      entity: 'category',
      entityId: category.id,
      action: 'create',
      summary: `Created category ${category.name}`,
    });

    return reply.status(201).send(category);
  });

  app.patch('/categories/:id', async (request, reply) => {
    const { id } = idParams.parse(request.params);
    const input = categoryInputSchema.partial().parse(request.body);

    const before = await app.repositories.categories.get(id);
    if (!before) return notFound(reply, 'Category not found');

    if (input.kind === 'income' && (await app.repositories.budgets.hasBudget(id))) {
      return fail(
        reply,
        409,
        'category_budgeted',
        `${before.name} has a budget. Only spending can be budgeted, so it cannot become income.`,
      );
    }

    const category = await app.repositories.categories.update(id, input);
    if (!category) return notFound(reply, 'Category not found');

    await app.repositories.audit.record({
      actor: 'user',
      entity: 'category',
      entityId: id,
      action: 'update',
      summary: `Updated category ${category.name}`,
      changes: (['name', 'color', 'kind'] as const)
        .filter((field) => before[field] !== category[field])
        .map((field) => ({ field, from: before[field], to: category[field] })),
    });

    return category;
  });

  app.delete('/categories/:id', async (request, reply) => {
    const { id } = idParams.parse(request.params);
    const category = await app.repositories.categories.get(id);
    if (!category) return notFound(reply, 'Category not found');

    await app.repositories.categories.delete(id);
    await app.repositories.decisions.closeOrphans();
    await app.repositories.audit.record({
      actor: 'user',
      entity: 'category',
      entityId: id,
      action: 'delete',
      // Transactions keep their row and simply become uncategorized.
      summary: `Deleted category ${category.name}`,
    });

    return reply.status(204).send();
  });
}
