import { tool, type ToolSet } from 'ai';
import { z } from 'zod';

import { HOME_CURRENCY, type SubscriptionInput } from '@finai/shared';
import type { Repositories } from '../db/repositories/index.js';
import type { RuleSubject } from '../db/repositories/transactions.js';
import { AssistantActions, type Scope } from '../review/actions.js';
import { matching } from '../review/matching.js';
import { undoDecision } from '../review/undo.js';
import { previewPayments } from '../subscriptions/service.js';
import {
  briefDecision,
  briefLeg,
  briefRule,
  briefSubscription,
  briefTransaction,
} from './describe.js';

/** Keeps a single tool result from swallowing the model's context. */
const MAX_PAGE_SIZE = 200;

/** Matches shown for each category a rule would touch. */
const EXAMPLES_PER_CATEGORY = 8;

/**
 * The assistant's hands.
 *
 * Everything the agent is allowed to do to your finances is one of these tools.
 * The model only ever sees the tools a request lists, and this is the only list,
 * so this file is the whole of its reach and reviewing it is how you know what
 * it can do.
 *
 * It decides what transactions were for: categories, rules, subscriptions and
 * which rows are transfers. All of that goes through AssistantActions. It cannot create, edit or delete a transaction, an
 * account or a connection, because those are records of what a bank did. Budgets
 * are the user's plans, so only the chat can set them.
 *
 * Reviewing an import it is on its own, so it can only change that batch, and
 * has to say how sure it is of each change. In chat the user is directing it, so
 * it can correct anything it got wrong, and settle the decisions about it.
 */
export function createTools(repositories: Repositories, scope: Scope): ToolSet {
  const actions = new AssistantActions(repositories, scope);
  const chatting = scope.source === 'chat';
  const tools: ToolSet = {};

  // A model can ask for several tools at once. Changes read what is there before
  // and after, so two of them overlapping would be credited with each other's.
  let queue: Promise<unknown> = Promise.resolve();

  const register = <Shape extends z.ZodRawShape>(
    name: string,
    definition: { description: string; inputSchema: Shape },
    execute: (input: z.infer<z.ZodObject<Shape>>) => Promise<unknown>,
  ): void => {
    tools[name] = tool({
      description: definition.description,
      inputSchema: z.object(definition.inputSchema) as z.ZodType<z.infer<z.ZodObject<Shape>>>,
      execute: async (input) => {
        const run = queue.then(() => execute(input));
        queue = run.catch(() => undefined);
        return JSON.stringify(await run);
      },
    });
  };

  const reason = z
    .string()
    .trim()
    .min(1)
    .max(500)
    .describe(
      chatting
        ? 'What the user told you, in a sentence that makes sense on its own. It is kept with any decision this replaces and shown to you in later reviews, which is how you learn from it.'
        : 'One or two short sentences for the user: what this is and how you can tell.',
    );
  const confidence = z
    .number()
    .int()
    .min(0)
    .max(100)
    .describe(
      'How likely the user is to agree, as a percentage. They review the lowest first, so a guess has to look like one.',
    );
  // Chat is only ever offered the reason; the type covers both.
  const judgement = (chatting ? { reason } : { reason, confidence }) as {
    reason: typeof reason;
    confidence: z.ZodType<number | undefined>;
  };

  /* ---------- looking things up ---------- */

  register(
    'list_transactions',
    {
      description:
        "Transactions, newest first by default. Amounts are integer minor units and negative means money left the account. `homeAmountMinor` is the amount in GBP at that day's rate, given when the account is in another currency, and `totals` are in GBP. Search here to see how something was categorized before. `byRule` names the rule that chose the category. `yourUnconfirmedGuess` means you chose it yourself, with that confidence, and the user has not confirmed it. `transfer` is set when it moved money between two of the user's own accounts, which is neither income nor spending; `suggestedTransfer` is a row that might be the other half.",
      inputSchema: {
        page: z.number().int().min(1).optional(),
        pageSize: z.number().int().min(1).max(MAX_PAGE_SIZE).optional(),
        search: z.string().optional().describe('Matches description, notes and account name.'),
        accountId: z.string().uuid().optional(),
        categoryId: z.string().uuid().optional(),
        uncategorized: z.boolean().optional(),
        subscriptionId: z.string().uuid().optional().describe('Only payments for this one.'),
        possibleTransfers: z
          .boolean()
          .optional()
          .describe('Only rows that look like half of an undecided transfer.'),
        from: z.string().optional().describe('Inclusive ISO date, e.g. "2026-08-01".'),
        to: z.string().optional().describe('Inclusive ISO date.'),
        sort: z.enum(['postedAt', 'amountMinor', 'description']).optional(),
        direction: z.enum(['asc', 'desc']).optional(),
      },
    },
    async (query) => {
      const { items, page, total, totalPages, totals } =
        await repositories.transactions.list(query);
      const guesses = await repositories.decisions.unconfirmed(items.map((item) => item.id));
      return {
        items: items.map((item) => ({ ...briefTransaction(item), ...guess(guesses, item.id) })),
        page,
        total,
        totalPages,
        totals,
      };
    },
  );

  register(
    'find_transfer_candidates',
    {
      description:
        'Rows in other accounts within 30 days that would cancel a transaction out: exactly in the same currency, or about the same value in another when money was exchanged. Use it when something reads like a transfer but has no suggestedTransfer.',
      inputSchema: { transactionId: z.string().uuid() },
    },
    async ({ transactionId }) =>
      (await repositories.transactions.transferCandidates(transactionId)).map(briefLeg),
  );

  register(
    'list_categories',
    {
      description: 'Every category, with its id.',
      inputSchema: {},
    },
    async () =>
      (await repositories.categories.list()).map(({ id, name, kind }) => ({ id, name, kind })),
  );

  register(
    'list_rules',
    {
      description:
        'Every rule. Those with a pattern are listed in the order they are tried, and the first one that matches an arriving transaction categorizes it; `transactions` is how many have their category because of it. Those without a pattern are guidance from the user, which you follow. `note` is the reasoning behind a rule.',
      inputSchema: {},
    },
    async () => (await repositories.rules.list()).map(briefRule),
  );

  /* ---------- rules ---------- */

  const pattern = z
    .string()
    .min(1)
    .max(300)
    .describe(
      'A JavaScript regular expression, without slashes, tested against the description and the notes separately and ignoring case. For example "\\\\btesco\\\\b".',
    );
  const direction = z
    .enum(['in', 'out'])
    .nullable()
    .optional()
    .describe('Only money coming in or going out. Leave out for both.');
  const accountId = z
    .string()
    .uuid()
    .nullable()
    .optional()
    .describe('Only this account. Leave out for all of them.');
  const amount = z.number().int().min(0).nullable().optional();
  const amounts = {
    minAmountMinor: amount.describe(
      'Only amounts of at least this size, in minor units of GBP and ignoring the sign. Foreign amounts are converted first. Give the same figure as the maximum for an exact amount, which suits a subscription or rent; leave some room if the price drifts. Leave out for no limit.',
    ),
    maxAmountMinor: amount.describe('Only amounts of at most this size, in the same way.'),
  };

  const note = z
    .string()
    .trim()
    .min(1)
    .max(1000)
    .nullable()
    .optional()
    .describe(
      'What to remember about this rule, such as why it is there or when it does not hold. You read it on every later review. Keep anything the user said that is already in it.',
    );

  register(
    'preview_rule',
    {
      description:
        'Shows what a pattern matches across every transaction there is, grouped by the category each one has now, without changing anything. Always do this before adding or changing a rule: matches that already belong to another category are the side effects it would have on future imports.',
      inputSchema: { pattern, direction, accountId, ...amounts },
    },
    async (input) => {
      const rows = matching(
        {
          pattern: input.pattern,
          direction: input.direction ?? null,
          accountId: input.accountId ?? null,
          minAmountMinor: input.minAmountMinor ?? null,
          maxAmountMinor: input.maxAmountMinor ?? null,
        },
        await repositories.transactions.ruleSubjects(),
      );
      return {
        total: rows.length,
        ...(scope.source === 'review'
          ? { inThisBatch: rows.filter((row) => scope.batch.has(row.id)).map((row) => row.id) }
          : {}),
        byCategory: await groupByCategory(repositories, rows),
      };
    },
  );

  register(
    'create_rule',
    {
      description: chatting
        ? 'Adds a rule that categorizes transactions as they are imported from now on. It does not touch existing ones; use apply_rule for that. Newer rules win over older ones.'
        : 'Adds a rule for this and future imports. It categorizes matching transactions in this batch right away, except those you have categorized yourself. Newer rules win over older ones.',
      inputSchema: {
        name: z.string().trim().min(1).max(80).describe('Short, for the user, e.g. "Tesco".'),
        pattern,
        note,
        direction,
        accountId,
        ...amounts,
        categoryId: z.string().uuid(),
        ...judgement,
      },
    },
    async ({ confidence, reason, ...input }) =>
      outcome(
        await actions.createRule(
          {
            ...input,
            note: input.note ?? null,
            direction: input.direction ?? null,
            accountId: input.accountId ?? null,
            minAmountMinor: input.minAmountMinor ?? null,
            maxAmountMinor: input.maxAmountMinor ?? null,
          },
          { confidence, reason },
        ),
      ),
  );

  register(
    'update_rule',
    {
      description: `Changes a rule. Leave out whatever stays the same, and give null to remove a limit. Transactions from earlier imports keep their categories${chatting ? '; use apply_rule to bring them into line' : ''}.`,
      inputSchema: {
        ruleId: z.string().uuid(),
        name: z.string().trim().min(1).max(80).optional(),
        pattern: pattern.optional(),
        note,
        direction,
        accountId,
        ...amounts,
        categoryId: z.string().uuid().optional(),
        ...judgement,
      },
    },
    async ({ ruleId, confidence, reason, ...changes }) =>
      outcome(await actions.updateRule(ruleId, defined(changes), { confidence, reason })),
  );

  register(
    'delete_rule',
    {
      description:
        'Deletes a rule. Transactions from earlier imports keep their categories. To take back everything a mistaken rule did, undo the decision that created it instead.',
      inputSchema: { ruleId: z.string().uuid(), ...judgement },
    },
    async ({ ruleId, ...rest }) => actions.deleteRule(ruleId, rest),
  );

  /* ---------- transactions ---------- */

  register(
    'categorize_transactions',
    {
      description:
        'Sets the category of one or more transactions, each with its own reason. Replaces whatever category, split or rule was there. Fails for a transfer, which has no category. Use a rule instead for anything that will come back and always means the same thing.',
      inputSchema: {
        items: z
          .array(
            z.object({
              transactionId: z.string().uuid(),
              categoryId: z.string().uuid(),
              ...judgement,
            }),
          )
          .min(1)
          .max(MAX_PAGE_SIZE),
      },
    },
    async ({ items }) =>
      eachOf(named(items), async ({ transactionId, categoryId, confidence, reason }) => {
        const { changed } = await actions.categorize(transactionId, categoryId, {
          confidence,
          reason,
        });
        return changed ? 'changed' : 'alreadyRight';
      }),
  );

  const pair = {
    transactionId: z.string().uuid(),
    otherId: z.string().uuid().describe('The row in the other account.'),
    ...judgement,
  };

  register(
    'pair_transfers',
    {
      description:
        "Joins two rows into a transfer between the user's own accounts, so they no longer count as income and spending. The amounts have to cancel out exactly, or be worth about the same when the currencies differ. Any category either row had is dropped.",
      inputSchema: { pairs: z.array(z.object(pair)).min(1).max(MAX_PAGE_SIZE) },
    },
    async ({ pairs }) =>
      eachOf(named(pairs), async ({ transactionId, otherId, confidence, reason }) => {
        await actions.pairTransfer(transactionId, otherId, { confidence, reason });
        return 'changed';
      }),
  );

  register(
    'keep_separate',
    {
      description:
        'Says that a transaction and its suggestedTransfer are not a transfer after all, so they stop being suggested. Both still need a category.',
      inputSchema: { pairs: z.array(z.object(pair)).min(1).max(MAX_PAGE_SIZE) },
    },
    async ({ pairs }) =>
      eachOf(named(pairs), async ({ transactionId, otherId, confidence, reason }) => {
        await actions.keepSeparate(transactionId, otherId, { confidence, reason });
        return 'changed';
      }),
  );

  register(
    'create_category',
    {
      description:
        'Adds a category. Prefer an existing one, and never add a near-duplicate or one for a single merchant.',
      inputSchema: {
        name: z.string().trim().min(1).max(60),
        kind: z.enum(['expense', 'income']).optional().describe('Defaults to expense.'),
        color: hexColor,
        ...judgement,
      },
    },
    async ({ confidence, reason, ...input }) =>
      actions.createCategory(defined(input), { confidence, reason }),
  );

  /* ---------- subscriptions ---------- */

  const cycle = z
    .object({
      unit: z.enum(['week', 'month', 'year']),
      count: z.number().int().min(1).max(60),
    })
    .describe('How often it charges, e.g. {"unit": "month", "count": 3} for quarterly.');
  const billed = {
    amountMinor: z
      .number()
      .int()
      .positive()
      .describe('The latest price of one charge, in minor units.'),
    currency: z.string().length(3).describe('What it is billed in, e.g. "GBP".'),
    cycle,
  };
  const subscriptionName = z.string().trim().min(1).max(80);
  const aboutIt = z.string().trim().min(1).max(2000).nullable().optional();
  const newSubscription = {
    name: subscriptionName.describe('The product, e.g. "AppleCare", or else the merchant.'),
    ...billed,
    pattern,
    accountId,
    ...amounts,
    notes: aboutIt.describe('Anything worth keeping that the other fields do not say.'),
  };

  register(
    'list_subscriptions',
    {
      description:
        "Every subscription: 'suggested' waits for the user, 'live' is running, 'archived' has ended, and 'dismissed' is a suggestion the user turned down. `homeMonthlyMinor` is the cost in GBP spread over months. `overdue` means the payment that was due has not come, and `chargedSinceArchived` that it still charges.",
      inputSchema: {},
    },
    async () => (await repositories.subscriptions.list()).map(briefSubscription),
  );

  register(
    'preview_subscription',
    {
      description:
        "Shows which past transactions a subscription would recognise as its payments, newest first, without changing anything. 'too-soon' ones fit but follow another too closely, and 'other-subscription' ones already belong to another. Do this before adding a subscription or changing how it recognises payments.",
      inputSchema: {
        pattern,
        cycle,
        accountId,
        ...amounts,
        subscriptionId: z.string().uuid().optional().describe('When changing an existing one.'),
      },
    },
    async ({ subscriptionId, ...input }) =>
      previewPayments(repositories, {
        cycle: input.cycle,
        ...matcherOf(input),
        ...(subscriptionId === undefined ? {} : { subscriptionId }),
      }),
  );

  const paymentsOf = async (id: string) => {
    const { items } = await repositories.transactions.list({ subscriptionId: id, pageSize: 12 });
    return items.map((item) => ({
      date: item.postedAt,
      description: item.description,
      amountMinor: item.amountMinor,
    }));
  };

  register(
    chatting ? 'add_subscription' : 'suggest_subscription',
    {
      description: chatting
        ? 'Adds a subscription the user told you about, as live. Its past payments are linked straight away, and later ones as they arrive. Leave the pattern out only if there is nothing to recognise it by.'
        : 'Suggests a subscription to the user, with the payments it recognises linked to it.',
      inputSchema: chatting
        ? {
            ...newSubscription,
            pattern: pattern.nullable().optional(),
            nextPaymentAt: z.iso
              .date()
              .nullable()
              .optional()
              .describe('Only needed while it has no payments.'),
            ...judgement,
          }
        : { ...newSubscription, ...judgement },
    },
    async (raw) => {
      const input = raw as z.infer<z.ZodObject<typeof newSubscription>> & {
        nextPaymentAt?: string | null;
        reason: string;
        confidence?: number;
      };
      const subscription = await actions.addSubscription(
        {
          name: input.name,
          amountMinor: input.amountMinor,
          currency: input.currency.toUpperCase(),
          cycle: input.cycle,
          nextPaymentAt: input.nextPaymentAt ?? null,
          notes: input.notes ?? null,
          ...matcherOf(input),
        },
        { reason: input.reason, confidence: input.confidence },
      );
      return {
        subscription: briefSubscription(subscription),
        payments: await paymentsOf(subscription.id),
      };
    },
  );

  register(
    'update_subscription',
    {
      description: `Changes a subscription${chatting ? '' : ' you suggested'}. Leave out whatever stays the same, and give null to remove a limit. Payments are matched again over all of history, except those linked or unlinked by hand.`,
      inputSchema: {
        subscriptionId: z.string().uuid(),
        name: subscriptionName.optional(),
        amountMinor: billed.amountMinor.optional(),
        currency: billed.currency.optional(),
        cycle: cycle.optional(),
        pattern: pattern.nullable().optional(),
        accountId,
        ...amounts,
        notes: aboutIt,
      },
    },
    async ({ subscriptionId, ...changes }) => {
      const given = defined(changes) as Partial<SubscriptionInput>;
      const subscription = await actions.updateSubscription(subscriptionId, {
        ...given,
        ...(given.currency === undefined ? {} : { currency: given.currency.toUpperCase() }),
      });
      return {
        subscription: briefSubscription(subscription),
        payments: await paymentsOf(subscriptionId),
      };
    },
  );

  const payments = {
    subscriptionId: z.string().uuid(),
    transactionIds: z.array(z.string().uuid()).min(1).max(MAX_PAGE_SIZE),
  };

  register(
    'link_subscription_payments',
    {
      description:
        'Says that transactions are payments for a subscription that did not recognise them by itself.',
      inputSchema: payments,
    },
    async ({ subscriptionId, transactionIds }) =>
      eachOf(
        transactionIds.map((id) => ({ id })),
        async ({ id }) =>
          (await actions.linkPayment(subscriptionId, id)).changed ? 'changed' : 'alreadyRight',
      ),
  );

  if (!chatting) return tools;

  /* ---------- only when the user is there to direct it ---------- */

  register(
    'add_guidance',
    {
      description:
        'Remembers something the user told you that no pattern can express, as a rule that is only text. You are shown it on every later review and follow it with your own judgement. For example "Payments to Sam are rent on the 1st and otherwise shared groceries". If a pattern can express it, use create_rule with a note instead. Change or remove it with update_rule and delete_rule.',
      inputSchema: {
        name: z.string().trim().min(1).max(80).describe('Short, for the user, e.g. "Sam".'),
        note: z.string().trim().min(1).max(1000).describe('What to do, complete on its own.'),
        accountId,
      },
    },
    async ({ name, note: text, accountId: onAccount }) =>
      outcome(
        await actions.createRule(
          {
            name,
            note: text,
            pattern: null,
            direction: null,
            accountId: onAccount ?? null,
            minAmountMinor: null,
            maxAmountMinor: null,
            categoryId: null,
          },
          { reason: text },
        ),
      ),
  );

  register(
    'apply_rule',
    {
      description:
        'Applies a rule to transactions that are already here, replacing the category they have. Give transactionIds for particular ones, or a date range, or neither for every match in history. Only rows the rule matches are changed. Use preview_rule first to see which those are.',
      inputSchema: {
        ruleId: z.string().uuid(),
        transactionIds: z.array(z.string().uuid()).min(1).max(1000).optional(),
        from: z.string().optional().describe('Inclusive ISO date.'),
        to: z.string().optional().describe('Inclusive ISO date.'),
        onlyUncategorized: z
          .boolean()
          .optional()
          .describe('Leaves alone anything that already has a category.'),
        ...judgement,
      },
    },
    async ({ ruleId, confidence, reason, ...target }) =>
      actions.applyRule(ruleId, defined(target), { confidence, reason }),
  );

  register(
    'split_transaction',
    {
      description:
        'Divides one transaction between categories. The amounts carry the same sign as the transaction and have to add up to it exactly.',
      inputSchema: {
        transactionId: z.string().uuid(),
        splits: z
          .array(z.object({ categoryId: z.string().uuid(), amountMinor: z.number().int() }))
          .min(2)
          .max(50),
        ...judgement,
      },
    },
    async ({ transactionId, splits, ...rest }) => {
      await actions.split(transactionId, splits, rest);
      return { changed: 1 };
    },
  );

  register(
    'unpair_transfer',
    {
      description:
        'Separates a transfer back into two transactions. Both come back uncategorized and need a category.',
      inputSchema: { transactionId: z.string().uuid(), ...judgement },
    },
    async ({ transactionId, ...rest }) => {
      const separated = await actions.unpairTransfer(transactionId, rest);
      return briefTransaction(separated);
    },
  );

  register(
    'update_category',
    {
      description: 'Renames a category, or changes its colour or whether it is income.',
      inputSchema: {
        categoryId: z.string().uuid(),
        name: z.string().trim().min(1).max(60).optional(),
        kind: z.enum(['expense', 'income']).optional(),
        color: hexColor,
      },
    },
    async ({ categoryId, ...changes }) => actions.updateCategory(categoryId, defined(changes)),
  );

  register(
    'delete_category',
    {
      description:
        'Deletes a category that no transaction, rule or budget uses. To merge one into another, move its transactions and rules first.',
      inputSchema: { categoryId: z.string().uuid() },
    },
    async ({ categoryId }) => {
      await actions.deleteCategory(categoryId);
      return { deleted: true };
    },
  );

  register(
    'list_decisions',
    {
      description:
        'What you decided by yourself while reviewing imports, with your confidence and reason. Open ones come least confident first and are waiting for the user. "superseded" means something later replaced it. Look here to find out why a transaction is categorized the way it is. A category that came from a rule has no decision of its own; look up the rule.',
      inputSchema: {
        page: z.number().int().min(1).optional(),
        pageSize: z.number().int().min(1).max(100).optional(),
        status: z.enum(['open', 'approved', 'undone', 'superseded']).optional(),
        transactionId: z.string().uuid().optional(),
        ruleId: z.string().uuid().optional(),
      },
    },
    async (query) => {
      const { items, ...page } = await repositories.decisions.list(query, 5);
      return { ...page, items: items.map(briefDecision) };
    },
  );

  register(
    'get_decision',
    {
      description: 'One decision, with every transaction it changed.',
      inputSchema: { decisionId: z.string().uuid() },
    },
    async ({ decisionId }) => {
      const decision = await repositories.decisions.get(decisionId, 1000);
      if (!decision) throw new Error(`No decision with id ${decisionId}`);
      return briefDecision(decision);
    },
  );

  register(
    'undo_decisions',
    {
      description:
        'Takes back decisions, putting transactions and rules back as they were. Undoing a rule that was created deletes it and uncategorizes everything it categorized, later imports included. When the right answer is known, making that change directly is enough and replaces the decision by itself.',
      inputSchema: { decisionIds: z.array(z.string().uuid()).min(1).max(MAX_PAGE_SIZE) },
    },
    async ({ decisionIds }) =>
      eachOf(
        decisionIds.map((id) => ({ id })),
        async ({ id }) => {
          if (!(await undoDecision(repositories, id, 'assistant'))) {
            throw new Error(`No decision with id ${id}`);
          }
          return 'changed';
        },
      ),
  );

  register(
    'resolve_decisions',
    {
      description:
        'Takes decisions off the list waiting for the user, without changing any transaction or rule. "approved" is for ones the user agrees with. "obsolete" is for ones that no longer matter, for instance because of what you have just changed. Changing a transaction or rule already closes the decisions it replaces, so this is only for what is left.',
      inputSchema: {
        decisionIds: z.array(z.string().uuid()).min(1).max(MAX_PAGE_SIZE),
        outcome: z.enum(['approved', 'obsolete']),
        reason: reason.optional(),
      },
    },
    async ({ decisionIds, outcome: result, reason: note }) => ({
      resolved:
        result === 'approved'
          ? await repositories.decisions.approveIds(decisionIds)
          : await repositories.decisions.dismiss(decisionIds, note),
    }),
  );

  register(
    'unlink_subscription_payments',
    {
      description:
        'Says that transactions are not payments for a subscription, even though they look it. They stay unlinked. If many are wrong, change how it recognises payments instead.',
      inputSchema: payments,
    },
    async ({ subscriptionId, transactionIds }) =>
      eachOf(
        transactionIds.map((id) => ({ id })),
        async ({ id }) => {
          await actions.unlinkPayment(subscriptionId, id);
          return 'changed';
        },
      ),
  );

  register(
    'set_subscription_status',
    {
      description:
        "'live' accepts a suggestion or brings back an archived one, 'archived' is for one that has ended, and 'dismissed' turns a suggestion down for good.",
      inputSchema: {
        subscriptionIds: z.array(z.string().uuid()).min(1).max(MAX_PAGE_SIZE),
        status: z.enum(['live', 'archived', 'dismissed']),
      },
    },
    async ({ subscriptionIds, status }) =>
      eachOf(
        subscriptionIds.map((id) => ({ id })),
        async ({ id }) => {
          await actions.setSubscriptionStatus(id, status);
          return 'changed';
        },
      ),
  );

  register(
    'delete_subscription',
    {
      description:
        'Deletes a subscription. Its transactions stay. One that has merely ended should be archived instead, which keeps its history.',
      inputSchema: { subscriptionId: z.string().uuid() },
    },
    async ({ subscriptionId }) => {
      await actions.deleteSubscription(subscriptionId);
      return { deleted: true };
    },
  );

  register(
    'list_accounts',
    {
      description:
        'Every account, with its derived balance in integer minor units (pence/cents) of its own currency, the same in GBP as `homeBalanceMinor`, and the state of the connection feeding it, if any.',
      inputSchema: {},
    },
    async () => repositories.accounts.list(),
  );

  register(
    'get_budgets',
    {
      description:
        'Budgets for one month, and all spending in it, in GBP; spending in other currencies is converted. Budgets restart every January: monthly ones add their amount each month and carry the difference forward, annual ones have the full amount from the start. `availableMinor` is what is left and is negative when over budget. `other` is spending no budget covers. In these figures spending is positive. `settings` lists every budget there is, with any change already scheduled as `next`.',
      inputSchema: {
        month: z
          .string()
          .regex(/^\d{4}-(0[1-9]|1[0-2])$/)
          .describe('For example "2026-08".'),
      },
    },
    async ({ month }) => repositories.budgets.month(month),
  );

  const budgetTiming = {
    month: z
      .string()
      .regex(/^\d{4}-(0[1-9]|1[0-2])$/)
      .describe('The month the change is made from, normally the current one, e.g. "2026-08".'),
    scope: z
      .enum(['year', 'month', 'next-year'])
      .describe(
        '"year" applies to the whole calendar year of that month, as if it had been so since January, which changes how much has built up to date. "month" applies from that month on and leaves earlier months alone. "next-year" starts the following January. Use "year" for a new budget and "month" for a change of mind, unless the user says otherwise.',
      ),
  };

  /** Shows the outcome rather than echoing the request, since scheduled changes can remain. */
  const budgetsNow = async (month: string, categoryIds: string[]) => {
    const { settings, lines } = await repositories.budgets.month(month);
    return {
      month,
      currency: HOME_CURRENCY,
      budgets: categoryIds.map((id) => {
        const setting = settings.find((item) => item.categoryId === id);
        const line = lines.find((item) => item.categoryId === id);
        return {
          categoryId: id,
          current: setting?.current ?? null,
          next: setting?.next ?? null,
          ...(line ? { availableMinor: line.availableMinor } : {}),
        };
      }),
    };
  };

  register(
    'set_budgets',
    {
      description:
        'Creates budgets or changes existing ones, for one or more spending categories. A monthly budget adds its amount each month and carries the difference forward; an annual one is all available from January and suits costs that come a few times a year. If the user leaves the amounts to you, base them on past spending from get_budgets and say how you got there.',
      inputSchema: {
        budgets: z
          .array(
            z.object({
              categoryId: z.string().uuid(),
              period: z.enum(['monthly', 'annual']),
              amountMinor: z
                .number()
                .int()
                .positive()
                .describe('Per month or per year, depending on the period, in minor units.'),
            }),
          )
          .min(1)
          .max(100),
        ...budgetTiming,
      },
    },
    async ({ budgets, month, scope: applies }) => {
      const result = await eachOf(
        budgets.map((budget) => ({ ...budget, id: budget.categoryId })),
        async ({ categoryId, period, amountMinor }) => {
          await actions.assignBudget(categoryId, {
            month,
            scope: applies,
            amount: { period, amountMinor },
          });
          return 'changed';
        },
      );
      return {
        ...result,
        ...(await budgetsNow(
          month,
          budgets.map((budget) => budget.categoryId),
        )),
      };
    },
  );

  register(
    'delete_budgets',
    {
      description:
        'Removes the budgets of one or more categories. Their transactions stay, and their spending counts under "Other" from then on. With scope "year" it is as if there had been no budget this year; with "month" it stops from that month and what came before is kept. Past years are not touched. A change already scheduled for a later year stays; `next` in the result shows it.',
      inputSchema: {
        categoryIds: z.array(z.string().uuid()).min(1).max(100),
        ...budgetTiming,
      },
    },
    async ({ categoryIds, month, scope: applies }) => {
      const result = await eachOf(
        categoryIds.map((id) => ({ id })),
        async ({ id }) => {
          await actions.assignBudget(id, { month, scope: applies, amount: null });
          return 'changed';
        },
      );
      return { ...result, ...(await budgetsNow(month, categoryIds)) };
    },
  );

  register(
    'list_connections',
    {
      description:
        'Bank feeds and their health. A status of "disconnected" on an account means its open banking consent expired and the user has to reconnect at the provider.',
      inputSchema: {},
    },
    async () => repositories.connections.list(),
  );

  register(
    'list_audit_events',
    {
      description: 'What has been changed and by whom, newest first.',
      inputSchema: {
        page: z.number().int().min(1).optional(),
        pageSize: z.number().int().min(1).max(MAX_PAGE_SIZE).optional(),
        actors: z.array(z.enum(['user', 'assistant', 'system'])).optional(),
        entity: z
          .enum(['transaction', 'account', 'category', 'budget', 'rule', 'subscription'])
          .optional(),
        entityId: z.string().optional(),
      },
    },
    async (query) => repositories.audit.list(query),
  );

  return tools;
}

/** What a search through history for subscriptions needs, out of what a review has. */
const SCAN_TOOLS = [
  'list_transactions',
  'list_subscriptions',
  'preview_subscription',
  'suggest_subscription',
  'update_subscription',
  'link_subscription_payments',
];

export function createSubscriptionTools(repositories: Repositories, runId: string): ToolSet {
  const tools = createTools(repositories, { source: 'review', runId, batch: new Set() });
  return Object.fromEntries(Object.entries(tools).filter(([name]) => SCAN_TOOLS.includes(name)));
}

function matcherOf(input: {
  pattern?: string | null | undefined;
  accountId?: string | null | undefined;
  minAmountMinor?: number | null | undefined;
  maxAmountMinor?: number | null | undefined;
}): Pick<SubscriptionInput, 'pattern' | 'accountId' | 'minAmountMinor' | 'maxAmountMinor'> {
  return {
    pattern: input.pattern ?? null,
    accountId: input.accountId ?? null,
    minAmountMinor: input.minAmountMinor ?? null,
    maxAmountMinor: input.maxAmountMinor ?? null,
  };
}

const hexColor = z
  .string()
  .regex(/^#[0-9a-fA-F]{6}$/)
  .optional()
  .describe('Hex colour for the chip, e.g. "#22d3ee".');

/*
 * A tool that cannot do what it was asked throws, which reaches the model as a
 * failed result it can read and correct itself from. The turn carries on.
 */

/**
 * Runs a list of changes one by one. One that fails is reported beside the ones
 * that worked, so the model does not have to repeat the whole list.
 */
async function eachOf<Item extends { id: string }>(
  items: Item[],
  run: (item: Item) => Promise<'changed' | 'alreadyRight'>,
): Promise<{ changed: number; alreadyRight?: number; failed?: { id: string; error: string }[] }> {
  let changed = 0;
  let alreadyRight = 0;
  const failed: { id: string; error: string }[] = [];

  for (const item of items) {
    try {
      if ((await run(item)) === 'changed') changed += 1;
      else alreadyRight += 1;
    } catch (error) {
      failed.push({
        id: item.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  if (failed.length === items.length) {
    throw new Error([...new Set(failed.map((failure) => failure.error))].join(' '));
  }
  return {
    changed,
    ...(alreadyRight > 0 ? { alreadyRight } : {}),
    ...(failed.length > 0 ? { failed } : {}),
  };
}

/** Reports a failure against the transaction it was about. */
function named<Item extends { transactionId: string }>(items: Item[]): (Item & { id: string })[] {
  return items.map((item) => ({ ...item, id: item.transactionId }));
}

function outcome({ rule, changed }: Awaited<ReturnType<AssistantActions['createRule']>>): {
  rule: Record<string, unknown>;
  changedInThisBatch?: string[];
} {
  return { rule: briefRule(rule), ...(changed.length > 0 ? { changedInThisBatch: changed } : {}) };
}

/**
 * Marks a category as the assistant's own unconfirmed choice. Without this it
 * reads its earlier guesses as evidence and grows surer of them every month.
 */
function guess(guesses: Map<string, number>, id: string): { yourUnconfirmedGuess?: number } {
  const confidence = guesses.get(id);
  return confidence === undefined ? {} : { yourUnconfirmedGuess: confidence };
}

async function groupByCategory(
  repositories: Repositories,
  rows: RuleSubject[],
): Promise<{ category: string; count: number; examples: unknown[] }[]> {
  const groups = new Map<string, RuleSubject[]>();
  for (const row of rows) {
    const category = row.isTransfer
      ? '(transfer)'
      : row.splitCount > 1
        ? '(split)'
        : (row.categoryName ?? '(uncategorized)');
    groups.set(category, [...(groups.get(category) ?? []), row]);
  }

  const shown = [...groups]
    .sort(([, a], [, b]) => b.length - a.length)
    .map(([category, members]) => ({
      category,
      count: members.length,
      examples: members.slice(0, EXAMPLES_PER_CATEGORY),
    }));
  const guesses = await repositories.decisions.unconfirmed(
    shown.flatMap(({ examples }) => examples.map((row) => row.id)),
  );

  return shown.map(({ examples, ...group }) => ({
    ...group,
    examples: examples.map((row) => ({
      id: row.id,
      date: row.postedAt,
      description: row.description,
      ...(row.notes === null ? {} : { notes: row.notes }),
      amountMinor: row.amountMinor,
      currency: row.currency,
      ...(row.currency === HOME_CURRENCY ? {} : { homeAmountMinor: row.homeAmountMinor }),
      account: `${row.accountBank} — ${row.accountName}`,
      ...guess(guesses, row.id),
    })),
  }));
}

/** Drops what was left out, so that it does not overwrite what is there. */
function defined<T extends Record<string, unknown>>(
  value: T,
): { [Key in keyof T]: Exclude<T[Key], undefined> } {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as {
    [Key in keyof T]: Exclude<T[Key], undefined>;
  };
}
