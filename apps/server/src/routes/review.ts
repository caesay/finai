import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { notFound } from '../lib/errors.js';
import { undoDecision } from '../review/undo.js';

const idParams = z.object({ id: z.string().uuid() });

const decisionQuerySchema = z.object({
  page: z.coerce.number().int().positive().optional(),
  pageSize: z.coerce.number().int().positive().max(200).optional(),
  status: z.enum(['open', 'approved', 'undone', 'superseded']).optional(),
  transactionId: z.string().uuid().optional(),
  ruleId: z.string().uuid().optional(),
});

const approveSchema = z.union([
  z.object({ ids: z.array(z.string().uuid()).min(1).max(1000) }),
  z.object({
    minConfidence: z.number().int().min(0).max(100),
    createdBefore: z.string().datetime(),
  }),
]);

/** What the assistant did to your transactions, and the rules it works from. */
export async function reviewRoutes(app: FastifyInstance): Promise<void> {
  const { decisions, rules, audit } = app.repositories;

  app.get('/review', async () => app.reviewer.status());

  /** Picks up whatever is waiting, for instance after a failure. */
  app.post('/review', async (_request, reply) => {
    app.reviewer.start();
    return reply.status(202).send(await app.reviewer.status());
  });

  /** Every batch it has reviewed, newest first, without the conversations. */
  app.get('/review/runs', async (request) => {
    const { page } = z
      .object({ page: z.coerce.number().int().positive().optional() })
      .parse(request.query);
    return app.repositories.reviewRuns.list(page);
  });

  app.get('/review/runs/:id', async (request, reply) => {
    const { id } = idParams.parse(request.params);
    return (await app.repositories.reviewRuns.get(id)) ?? notFound(reply, 'No such review');
  });

  app.get('/decisions', async (request) =>
    decisions.list(decisionQuerySchema.parse(request.query)),
  );

  app.post('/decisions/approve', async (request) => {
    const which = approveSchema.parse(request.body);
    const approved =
      'ids' in which
        ? await decisions.approveIds(which.ids)
        : await decisions.approveConfident(which.minConfidence, which.createdBefore);
    return { approved };
  });

  app.post('/decisions/:id/undo', async (request, reply) => {
    const { id } = idParams.parse(request.params);
    return (
      (await undoDecision(app.repositories, id, 'user')) ?? notFound(reply, 'No such decision')
    );
  });

  app.get('/rules', async () => rules.list());

  /** Creating and changing rules is the assistant's job; ask it in the chat. */
  app.delete('/rules/:id', async (request, reply) => {
    const { id } = idParams.parse(request.params);
    const rule = await rules.get(id);
    if (!rule) return notFound(reply, 'Rule not found');

    await rules.delete(id);
    await decisions.closeOrphans();
    await audit.record({
      actor: 'user',
      entity: 'rule',
      entityId: id,
      action: 'delete',
      summary: `Deleted the rule "${rule.name}"`,
    });
    return reply.status(204).send();
  });
}
