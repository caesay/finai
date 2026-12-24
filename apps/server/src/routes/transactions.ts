import type { Transaction } from '@finai/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { badRequest, notFound } from '../lib/errors.js';

const querySchema = z.object({
  page: z.coerce.number().int().positive().optional(),
  pageSize: z.coerce.number().int().positive().max(200).optional(),
  search: z.string().optional(),
  accountId: z.string().uuid().optional(),
  categoryId: z.string().uuid().optional(),
  uncategorized: z
    .enum(['true', 'false'])
    .transform((value) => value === 'true')
    .optional(),
  possibleTransfers: z
    .enum(['true', 'false'])
    .transform((value) => value === 'true')
    .optional(),
  subscriptionId: z.string().uuid().optional(),
  from: z.string().optional(),
  to: z.string().optional(),
  sort: z.enum(['postedAt', 'amountMinor', 'description']).optional(),
  direction: z.enum(['asc', 'desc']).optional(),
});

const transactionInputSchema = z.object({
  accountId: z.string().uuid(),
  postedAt: z.string().min(4),
  description: z.string().trim().min(1).max(500),
  amountMinor: z.number().int(),
  categoryId: z.string().uuid().nullable().optional(),
  splits: z
    .array(z.object({ categoryId: z.string().uuid().nullable(), amountMinor: z.number().int() }))
    .min(1)
    .max(50)
    .optional(),
  externalId: z.string().max(200).nullable().optional(),
  notes: z.string().max(2000).nullable().optional(),
});

const importSchema = z.object({
  accountId: z.string().uuid(),
  transactions: z
    .array(transactionInputSchema.omit({ accountId: true }))
    .min(1)
    .max(1000),
});

const idParams = z.object({ id: z.string().uuid() });
const otherSchema = z.object({ otherId: z.string().uuid() });

export async function transactionRoutes(app: FastifyInstance): Promise<void> {
  /** Your choice stands: the assistant neither overrides it nor asks about its own. */
  const settledByUser = async (
    ids: string[],
    replaced: 'category' | 'everything',
  ): Promise<void> => {
    await app.repositories.reviewQueue.remove(ids);
    await app.repositories.decisions.supersede(ids, replaced, { by: 'user' });
  };

  app.get('/transactions', async (request) => {
    const query = querySchema.parse(request.query);
    return app.repositories.transactions.list(query);
  });

  app.get('/transactions/:id', async (request, reply) => {
    const { id } = idParams.parse(request.params);
    const transaction = await app.repositories.transactions.get(id);
    return transaction ?? notFound(reply, 'Transaction not found');
  });

  app.post('/transactions', async (request, reply) => {
    const input = transactionInputSchema.parse(request.body);

    const account = await app.repositories.accounts.get(input.accountId);
    if (!account) return badRequest(reply, 'Unknown account');

    const created = await app.repositories.transactions.create(input, needsReview(input));
    app.reviewer.start();

    return reply.status(201).send(created);
  });

  /**
   * Bulk entry point for statement imports. Rows carrying an externalId that
   * the account has already seen are skipped so re-importing a statement is
   * safe.
   */
  app.post('/transactions/import', async (request, reply) => {
    const input = importSchema.parse(request.body);

    const account = await app.repositories.accounts.get(input.accountId);
    if (!account) return badRequest(reply, 'Unknown account');

    const externalIds = input.transactions
      .map((row) => row.externalId)
      .filter((value): value is string => typeof value === 'string' && value.length > 0);

    const seen = await app.repositories.transactions.findExternalIds(input.accountId, externalIds);

    const imported: Transaction[] = [];
    let skipped = 0;

    for (const row of input.transactions) {
      if (row.externalId && seen.has(row.externalId)) {
        skipped += 1;
        continue;
      }

      imported.push(
        await app.repositories.transactions.create(
          { ...row, accountId: input.accountId },
          needsReview(row),
        ),
      );
    }
    app.reviewer.start();

    return reply.status(201).send({ imported: imported.length, skipped, transactions: imported });
  });

  app.patch('/transactions/:id', async (request, reply) => {
    const { id } = idParams.parse(request.params);
    const input = transactionInputSchema.partial().omit({ accountId: true }).parse(request.body);

    const before = await app.repositories.transactions.get(id);
    if (!before) return notFound(reply, 'Transaction not found');

    const updated = await app.repositories.transactions.update(id, input);
    if (!updated) return notFound(reply, 'Transaction not found');
    if (input.categoryId !== undefined || input.splits !== undefined) {
      await settledByUser([id], 'category');
    }

    const changes = diff(before, updated);
    if (changes.length > 0) {
      await app.repositories.audit.record({
        actor: 'user',
        entity: 'transaction',
        entityId: id,
        action: 'update',
        summary: `Edited "${updated.description}"`,
        changes,
      });
    }

    return updated;
  });

  /** Rows that could be the other half of a transfer, for pairing by hand. */
  app.get('/transactions/:id/transfer-candidates', async (request) => {
    const { id } = idParams.parse(request.params);
    return app.repositories.transactions.transferCandidates(id);
  });

  app.post('/transactions/:id/transfer', async (request) => {
    const { id } = idParams.parse(request.params);
    const { otherId } = otherSchema.parse(request.body);

    const paired = await app.repositories.transactions.pairTransfer(id, otherId);
    await settledByUser([id, otherId], 'everything');
    await app.repositories.audit.record({
      actor: 'user',
      entity: 'transaction',
      entityId: id,
      action: 'update',
      summary: `Paired "${paired.description}" as a transfer ${paired.amountMinor < 0 ? 'to' : 'from'} ${paired.transfer?.accountBank ?? ''} — ${paired.transfer?.accountName ?? ''}`,
    });

    return paired;
  });

  app.delete('/transactions/:id/transfer', async (request, reply) => {
    const { id } = idParams.parse(request.params);

    const before = await app.repositories.transactions.get(id);
    const separated = await app.repositories.transactions.unpairTransfer(id);
    if (!separated) return notFound(reply, 'Transaction not found');
    await settledByUser([id, before?.transfer?.id ?? id], 'everything');

    await app.repositories.audit.record({
      actor: 'user',
      entity: 'transaction',
      entityId: id,
      action: 'update',
      summary: `Unpaired the transfer "${separated.description}"`,
    });

    return separated;
  });

  /** Stops suggesting that these two rows are one transfer. */
  app.post('/transactions/:id/transfer/dismiss', async (request, reply) => {
    const { id } = idParams.parse(request.params);
    const { otherId } = otherSchema.parse(request.body);

    const [row, other] = await Promise.all([
      app.repositories.transactions.get(id),
      app.repositories.transactions.get(otherId),
    ]);
    if (!row || !other) return notFound(reply, 'Transaction not found');

    await app.repositories.transactions.dismissTransfer(id, otherId);
    return reply.status(204).send();
  });

  app.delete('/transactions/:id', async (request, reply) => {
    const { id } = idParams.parse(request.params);
    const existing = await app.repositories.transactions.get(id);
    if (!existing) return notFound(reply, 'Transaction not found');

    await app.repositories.transactions.delete(id);
    await app.repositories.decisions.closeOrphans();
    await app.repositories.audit.record({
      actor: 'user',
      entity: 'transaction',
      entityId: id,
      action: 'delete',
      summary: `Deleted "${existing.description}"`,
    });

    return reply.status(204).send();
  });
}

/** A transaction that arrives with a category has nothing left to decide. */
function needsReview(input: { categoryId?: string | null; splits?: unknown }): { review: boolean } {
  return { review: !input.categoryId && input.splits === undefined };
}

/** Names every category on a row, with amounts when there is more than one. */
function describeCategories(transaction: Transaction): string | null {
  if (transaction.splits.length < 2) return transaction.categoryName;
  return transaction.splits
    .map((split) => `${split.categoryName ?? 'uncategorized'} ${String(split.amountMinor)}`)
    .join(', ');
}

function diff(
  before: Transaction,
  after: Transaction,
): { field: string; from: string | null; to: string | null }[] {
  const fields: (keyof Transaction)[] = ['description', 'amountMinor', 'postedAt', 'notes'];

  const changes = fields
    .filter((field) => before[field] !== after[field])
    .map((field) => ({
      field: String(field),
      from: before[field] === null ? null : String(before[field]),
      to: after[field] === null ? null : String(after[field]),
    }));

  const from = describeCategories(before);
  const to = describeCategories(after);
  if (from !== to) changes.push({ field: 'category', from, to });

  return changes;
}
