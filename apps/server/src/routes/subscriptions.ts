import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { badRequest, notFound } from '../lib/errors.js';
import {
  createSubscription,
  deleteSubscription,
  previewPayments,
  setPayment,
  setSubscriptionStatus,
  updateSubscription,
} from '../subscriptions/service.js';

const idParams = z.object({ id: z.string().uuid() });
const paymentParams = idParams.extend({ transactionId: z.string().uuid() });

const matcher = {
  pattern: z.string().trim().min(1).max(300).nullable(),
  accountId: z.string().uuid().nullable(),
  minAmountMinor: z.number().int().min(0).nullable(),
  maxAmountMinor: z.number().int().min(0).nullable(),
};
const cycle = z.object({
  unit: z.enum(['week', 'month', 'year']),
  count: z.number().int().min(1).max(99),
});

const inputSchema = z.object({
  ...matcher,
  cycle,
  name: z.string().trim().min(1).max(120),
  amountMinor: z.number().int().positive(),
  currency: z.string().trim().length(3).toUpperCase(),
  nextPaymentAt: z.iso.date().nullable(),
  notes: z.string().trim().max(2000).nullable(),
});

const previewSchema = z.object({ ...matcher, cycle, subscriptionId: z.string().uuid().optional() });

/** Subscriptions, and which transactions are payments for them. */
export async function subscriptionRoutes(app: FastifyInstance): Promise<void> {
  const { repositories } = app;

  app.get('/subscriptions', async () =>
    (await repositories.subscriptions.list()).filter((item) => item.status !== 'dismissed'),
  );

  app.get('/subscriptions/:id', async (request, reply) => {
    const { id } = idParams.parse(request.params);
    return (await repositories.subscriptions.get(id)) ?? notFound(reply, 'Subscription not found');
  });

  app.post('/subscriptions', async (request, reply) => {
    const parsed = inputSchema.safeParse(request.body);
    if (!parsed.success) return badRequest(reply, explain(parsed.error));
    const created = await createSubscription(repositories, parsed.data, 'user');
    void app.rates.ensure();
    return reply.status(201).send(created);
  });

  /** What a matcher would link, for the dialog to show while it is filled in. */
  app.post('/subscriptions/preview', async (request, reply) => {
    const parsed = previewSchema.safeParse(request.body);
    if (!parsed.success) return badRequest(reply, explain(parsed.error));
    const { subscriptionId, ...rest } = parsed.data;
    return previewPayments(repositories, {
      ...rest,
      ...(subscriptionId === undefined ? {} : { subscriptionId }),
    });
  });

  /** Has the assistant look through all of history. Costs a review's worth of tokens. */
  app.post('/subscriptions/scan', async (_request, reply) => {
    if (!app.assistant.configured) {
      return badRequest(reply, 'Looking for subscriptions needs an AI key');
    }
    app.reviewer.findSubscriptions();
    return reply.status(202).send(await app.reviewer.status());
  });

  app.patch('/subscriptions/:id', async (request, reply) => {
    const { id } = idParams.parse(request.params);
    const parsed = inputSchema.partial().safeParse(request.body);
    if (!parsed.success) return badRequest(reply, explain(parsed.error));
    if (!(await repositories.subscriptions.get(id))) {
      return notFound(reply, 'Subscription not found');
    }
    const changes = Object.fromEntries(
      Object.entries(parsed.data).filter(([, value]) => value !== undefined),
    );
    const updated = await updateSubscription(repositories, id, changes, 'user');
    void app.rates.ensure();
    return updated;
  });

  app.post('/subscriptions/:id/status', async (request, reply) => {
    const { id } = idParams.parse(request.params);
    const { status } = z
      .object({ status: z.enum(['live', 'archived', 'dismissed']) })
      .parse(request.body);
    if (!(await repositories.subscriptions.get(id))) {
      return notFound(reply, 'Subscription not found');
    }
    return setSubscriptionStatus(repositories, id, status, 'user');
  });

  app.delete('/subscriptions/:id', async (request, reply) => {
    const { id } = idParams.parse(request.params);
    if (!(await repositories.subscriptions.get(id))) {
      return notFound(reply, 'Subscription not found');
    }
    await deleteSubscription(repositories, id, 'user');
    return reply.status(204).send();
  });

  app.put('/subscriptions/:id/transactions/:transactionId', async (request, reply) => {
    const { id, transactionId } = paymentParams.parse(request.params);
    await setPayment(repositories, id, transactionId, true, 'user');
    return reply.status(204).send();
  });

  /** It stays unlinked, even though it may still match. */
  app.delete('/subscriptions/:id/transactions/:transactionId', async (request, reply) => {
    const { id, transactionId } = paymentParams.parse(request.params);
    await setPayment(repositories, id, transactionId, false, 'user');
    return reply.status(204).send();
  });
}

function explain(error: z.ZodError): string {
  const [issue] = error.issues;
  return issue ? `${issue.path.join('.')}: ${issue.message}` : 'That subscription is not valid';
}
