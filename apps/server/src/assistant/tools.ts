import { tool, type ToolSet } from 'ai';
import { z } from 'zod';

import type { Repositories } from '../db/repositories/index.js';

export interface ToolDeps {
  repositories: Repositories;
}

/** Keeps a single tool result from swallowing the model's context. */
const MAX_PAGE_SIZE = 200;

/**
 * The assistant's hands.
 *
 * Everything the agent is allowed to do to your finances is one of these tools.
 * The model only ever sees the tools a request lists, and this is the only list, so
 * this file is the whole of its reach and reviewing it is how you know what it
 * can do.
 *
 * Writes are deliberately narrow: it can categorize a transaction and add a
 * category, and that is all. It cannot create, edit or delete a
 * transaction, an account or a connection, because those are records of what
 * a bank did rather than opinions about it.
 */
export function createTools(deps: ToolDeps): ToolSet {
  const { repositories } = deps;
  const tools: ToolSet = {};

  const register = <Shape extends z.ZodRawShape>(
    name: string,
    definition: { description: string; inputSchema: Shape },
    execute: (input: z.infer<z.ZodObject<Shape>>) => Promise<string>,
  ): void => {
    tools[name] = tool({
      description: definition.description,
      inputSchema: z.object(definition.inputSchema) as z.ZodType<z.infer<z.ZodObject<Shape>>>,
      execute,
    });
  };

  register(
    'list_accounts',
    {
      description:
        'Every account, with its derived balance in integer minor units (pence/cents) and the state of the connection feeding it, if any.',
      inputSchema: {},
    },
    async () => json(await repositories.accounts.list()),
  );

  register(
    'list_categories',
    {
      description: 'Every category. Transactions refer to these by id.',
      inputSchema: {},
    },
    async () => json(await repositories.categories.list()),
  );

  register(
    'create_category',
    {
      description: 'Adds a category. Prefer an existing one; duplicates are a nuisance to merge.',
      inputSchema: {
        name: z.string().trim().min(1).max(60),
        kind: z.enum(['expense', 'income']).optional().describe('Defaults to expense.'),
        color: z
          .string()
          .regex(/^#[0-9a-fA-F]{6}$/)
          .optional()
          .describe('Hex colour for the chip, e.g. "#22d3ee".'),
      },
    },
    async ({ name, color, kind }) =>
      json(
        await repositories.categories.create({
          name,
          ...(color ? { color } : {}),
          ...(kind ? { kind } : {}),
        }),
      ),
  );

  register(
    'list_transactions',
    {
      description:
        "Transactions, newest first by default. Amounts are integer minor units and negative means money left the account. Use `uncategorized` to find what still needs a category. `splits` says which categories a transaction is divided between. `transfer` is set when it moved money between two of the user's own accounts, which is neither income nor spending; `suggestedTransfer` is a guess the user has not confirmed, and only they can.",
      inputSchema: {
        page: z.number().int().min(1).optional(),
        pageSize: z.number().int().min(1).max(MAX_PAGE_SIZE).optional(),
        search: z.string().optional().describe('Matches description, notes and account name.'),
        accountId: z.string().uuid().optional(),
        categoryId: z.string().uuid().optional(),
        uncategorized: z.boolean().optional(),
        possibleTransfers: z
          .boolean()
          .optional()
          .describe('Only rows that look like half of an unconfirmed transfer.'),
        from: z.string().optional().describe('Inclusive ISO date, e.g. "2026-08-01".'),
        to: z.string().optional().describe('Inclusive ISO date.'),
        sort: z.enum(['postedAt', 'amountMinor', 'description']).optional(),
        direction: z.enum(['asc', 'desc']).optional(),
      },
    },
    async (query) => json(await repositories.transactions.list(query)),
  );

  register(
    'set_transaction_category',
    {
      description:
        'Sets or clears the category on one transaction. On a split transaction this replaces the split. It fails on a transfer, which has no category.',
      inputSchema: {
        transactionId: z.string().uuid(),
        categoryId: z.string().uuid().nullable().describe('null clears the category.'),
      },
    },
    async ({ transactionId, categoryId }) => {
      const before = await repositories.transactions.get(transactionId);
      if (!before) throw new Error(`No transaction with id ${transactionId}`);

      if (categoryId !== null) {
        const category = await repositories.categories.get(categoryId);
        if (!category) throw new Error(`No category with id ${categoryId}`);
      }

      const updated = await repositories.transactions.update(transactionId, { categoryId });
      if (!updated) throw new Error('That transaction could not be updated');

      await repositories.audit.record({
        actor: 'assistant',
        entity: 'transaction',
        entityId: transactionId,
        action: 'update',
        summary: `Categorized "${updated.description}" as ${updated.categoryName ?? 'uncategorized'}`,
        changes: [{ field: 'categoryId', from: before.categoryName, to: updated.categoryName }],
      });

      return json(updated);
    },
  );

  register(
    'get_budgets',
    {
      description:
        'Budgets for one month, and all spending in it. Budgets restart every January: monthly ones add their amount each month and carry the difference forward, annual ones have the full amount from the start. `availableMinor` is what is left and is negative when over budget. `other` is spending no budget covers. In these figures spending is positive. Only the user can change a budget.',
      inputSchema: {
        month: z
          .string()
          .regex(/^\d{4}-(0[1-9]|1[0-2])$/)
          .describe('For example "2026-08".'),
        currency: z
          .string()
          .length(3)
          .optional()
          .describe('Defaults to the one most accounts are held in.'),
      },
    },
    async ({ month, currency }) =>
      json(await repositories.budgets.month(month, currency?.toUpperCase())),
  );

  register(
    'list_connections',
    {
      description:
        'Bank feeds and their health. A status of "disconnected" on an account means its open banking consent expired and the user has to reconnect at the provider.',
      inputSchema: {},
    },
    async () => json(await repositories.connections.list()),
  );

  register(
    'list_audit_events',
    {
      description: 'What has been changed and by whom, newest first.',
      inputSchema: {
        page: z.number().int().min(1).optional(),
        pageSize: z.number().int().min(1).max(MAX_PAGE_SIZE).optional(),
        actors: z.array(z.enum(['user', 'assistant', 'system'])).optional(),
        entity: z.enum(['transaction', 'account', 'category', 'budget']).optional(),
        entityId: z.string().optional(),
      },
    },
    async (query) => json(await repositories.audit.list(query)),
  );

  return tools;
}

/*
 * A tool that cannot do what it was asked throws, which reaches the model as a
 * failed result it can read and correct itself from. The turn carries on.
 */

function json(value: unknown): string {
  return JSON.stringify(value);
}
