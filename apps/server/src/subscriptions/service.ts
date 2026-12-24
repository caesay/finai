import type {
  AuditActor,
  AuditChange,
  Subscription,
  SubscriptionInput,
  SubscriptionPreview,
  SubscriptionPreviewRequest,
  SubscriptionStatus,
} from '@finai/shared';

import type { Repositories } from '../db/repositories/index.js';
import type { RuleSubject } from '../db/repositories/transactions.js';
import { assignPayments, canBePayment, findPayments } from './match.js';

/**
 * Everything that changes a subscription, for the page, the chat and the
 * assistant's own reviews alike. Each change is audited, and payments are matched
 * again afterwards, over all of history: unlike a category, which payment belongs
 * to what is not a judgement anybody made at the time.
 */

const PREVIEW_ROWS = 100;

/** Who gets first pick of a payment that more than one would take. */
const PRECEDENCE: SubscriptionStatus[] = ['live', 'archived', 'suggested'];

/** Something that cannot be done as asked. Fastify answers it with a 400. */
export class SubscriptionError extends Error {
  readonly statusCode = 400;
}

export async function createSubscription(
  repositories: Repositories,
  input: SubscriptionInput,
  actor: AuditActor,
  suggestion?: { reason: string; confidence: number },
): Promise<Subscription> {
  await check(repositories, input);
  const id = await repositories.subscriptions.create(input, {
    status: suggestion ? 'suggested' : 'live',
    reason: suggestion?.reason ?? null,
    confidence: suggestion?.confidence ?? null,
  });
  await matchPayments(repositories);
  await audit(
    repositories,
    actor,
    'create',
    id,
    `${suggestion ? 'Suggested' : 'Added'} the subscription ${input.name}`,
  );
  return existing(repositories, id);
}

export async function updateSubscription(
  repositories: Repositories,
  id: string,
  changes: Partial<SubscriptionInput>,
  actor: AuditActor,
): Promise<Subscription> {
  const before = toInput(await existing(repositories, id));
  const after = { ...before, ...changes };
  await check(repositories, after);

  await repositories.subscriptions.update(id, after);
  await matchPayments(repositories);

  const changed = (Object.keys(after) as (keyof SubscriptionInput)[])
    .map((field): AuditChange => ({ field, from: say(before[field]), to: say(after[field]) }))
    .filter(({ from, to }) => from !== to);
  if (changed.length > 0) {
    await audit(
      repositories,
      actor,
      'update',
      id,
      `Changed the subscription ${after.name}`,
      changed,
    );
  }
  return existing(repositories, id);
}

export async function setSubscriptionStatus(
  repositories: Repositories,
  id: string,
  status: Exclude<SubscriptionStatus, 'suggested'>,
  actor: AuditActor,
): Promise<Subscription> {
  const before = await existing(repositories, id);
  if (before.status === status) return before;
  if (status === 'dismissed' && before.status !== 'suggested') {
    throw new SubscriptionError(
      'Only a suggestion can be dismissed. Archive or delete it instead.',
    );
  }

  await repositories.subscriptions.setStatus(id, status);
  await matchPayments(repositories);

  const verb =
    status === 'live'
      ? before.status === 'suggested'
        ? 'Accepted'
        : 'Restored'
      : status === 'archived'
        ? 'Archived'
        : 'Dismissed';
  await audit(repositories, actor, 'update', id, `${verb} the subscription ${before.name}`);
  return existing(repositories, id);
}

export async function deleteSubscription(
  repositories: Repositories,
  id: string,
  actor: AuditActor,
): Promise<void> {
  const { name } = await existing(repositories, id);
  await repositories.subscriptions.delete(id);
  await matchPayments(repositories);
  await audit(repositories, actor, 'delete', id, `Deleted the subscription ${name}`);
}

/** Says that a transaction is a payment, or is not one. Either stands from then on. */
export async function setPayment(
  repositories: Repositories,
  id: string,
  transactionId: string,
  isPayment: boolean,
  actor: 'user' | 'assistant',
): Promise<void> {
  const subscription = await existing(repositories, id);
  const transaction = await repositories.transactions.get(transactionId);
  if (!transaction) throw new SubscriptionError(`No transaction with id ${transactionId}`);
  if (isPayment && subscription.status === 'dismissed') {
    throw new SubscriptionError('That suggestion was dismissed.');
  }
  if (isPayment && transaction.transfer) {
    throw new SubscriptionError('That is a transfer between your own accounts, not a payment.');
  }

  await repositories.subscriptions.setLink({
    subscriptionId: id,
    postingId: transactionId,
    state: isPayment ? 'linked' : 'excluded',
    source: actor,
  });
  await matchPayments(repositories);
  await audit(
    repositories,
    actor,
    'update',
    id,
    isPayment
      ? `Linked "${transaction.description}" to the subscription ${subscription.name}`
      : `Unlinked "${transaction.description}" from the subscription ${subscription.name}`,
  );
}

/** Works out again which payments belong to which subscription. */
export async function matchPayments({ subscriptions, transactions }: Repositories): Promise<void> {
  const active = (await subscriptions.list())
    .filter((item) => item.status !== 'dismissed')
    .sort((a, b) => PRECEDENCE.indexOf(a.status) - PRECEDENCE.indexOf(b.status));
  if (active.length === 0) return;

  const [rows, links] = await Promise.all([transactions.ruleSubjects(), subscriptions.links()]);
  await subscriptions.replaceMatches(
    assignPayments(
      active,
      rows,
      links.filter((link) => link.source !== 'match'),
    ),
  );
}

export async function previewPayments(
  { subscriptions, transactions }: Repositories,
  request: SubscriptionPreviewRequest,
): Promise<SubscriptionPreview> {
  const [all, links, rows] = await Promise.all([
    subscriptions.list(),
    subscriptions.links(),
    transactions.ruleSubjects(),
  ]);
  const status = new Map(all.map((item) => [item.id, item.status]));
  const own = links.filter((link) => link.subscriptionId === request.subscriptionId);
  // A suggestion gives its payments up to anything you add or accept.
  const taken = new Set(
    links
      .filter(
        (link) =>
          link.state === 'linked' &&
          link.subscriptionId !== request.subscriptionId &&
          (link.source !== 'match' || status.get(link.subscriptionId) !== 'suggested'),
      )
      .map((link) => link.postingId),
  );
  const byHand = new Set(
    own.filter((link) => link.source !== 'match').map((link) => link.postingId),
  );
  const settledIds = new Set(
    own
      .filter((link) => link.source !== 'match' && link.state === 'linked')
      .map((link) => link.postingId),
  );
  const settled = rows.filter((row) => settledIds.has(row.id));

  const open = rows.filter((row) => !byHand.has(row.id));
  const { payments, tooSoon } = withReadableErrors(() =>
    findPayments(
      request,
      open.filter((row) => !taken.has(row.id)),
      settled,
    ),
  );
  const elsewhere = withReadableErrors(() =>
    findPayments(
      request,
      open.filter((row) => taken.has(row.id)),
    ),
  );

  const describe =
    (outcome: SubscriptionPreview['rows'][number]['outcome']) => (row: RuleSubject) => ({
      id: row.id,
      postedAt: row.postedAt,
      description: row.description,
      amountMinor: row.amountMinor,
      currency: row.currency,
      homeAmountMinor: row.homeAmountMinor,
      accountBank: row.accountBank,
      accountName: row.accountName,
      outcome,
    });
  return {
    linkCount: payments.length + settled.length,
    rows: [
      ...[...payments, ...settled].map(describe('link')),
      ...tooSoon.map(describe('too-soon')),
      ...[...elsewhere.payments, ...elsewhere.tooSoon].map(describe('other-subscription')),
    ]
      .sort((a, b) => b.postedAt.localeCompare(a.postedAt))
      .slice(0, PREVIEW_ROWS),
  };
}

function toInput(subscription: Subscription): SubscriptionInput {
  return {
    name: subscription.name,
    amountMinor: subscription.amountMinor,
    currency: subscription.currency,
    cycle: subscription.cycle,
    nextPaymentAt: subscription.enteredNextPaymentAt,
    notes: subscription.notes,
    pattern: subscription.pattern,
    accountId: subscription.accountId,
    minAmountMinor: subscription.minAmountMinor,
    maxAmountMinor: subscription.maxAmountMinor,
  };
}

async function existing({ subscriptions }: Repositories, id: string): Promise<Subscription> {
  const subscription = await subscriptions.get(id);
  if (!subscription) throw new SubscriptionError(`No subscription with id ${id}`);
  return subscription;
}

async function check(
  { accounts, transactions }: Repositories,
  input: SubscriptionInput,
): Promise<void> {
  const { minAmountMinor: min, maxAmountMinor: max } = input;
  if (min !== null && max !== null && min > max) {
    throw new SubscriptionError('The smallest amount is larger than the largest one.');
  }
  if (input.accountId !== null && !(await accounts.get(input.accountId))) {
    throw new SubscriptionError(`No account with id ${input.accountId}`);
  }
  const rows = await transactions.ruleSubjects();
  withReadableErrors(() => findPayments(input, rows.filter(canBePayment)));
}

function withReadableErrors<T>(run: () => T): T {
  try {
    return run();
  } catch (error) {
    throw new SubscriptionError(error instanceof Error ? error.message : String(error));
  }
}

function say(value: SubscriptionInput[keyof SubscriptionInput]): string | null {
  if (value === null) return null;
  return typeof value === 'object'
    ? `every ${String(value.count)} ${value.unit}`
    : value.toString();
}

async function audit(
  { audit: log }: Repositories,
  actor: AuditActor,
  action: 'create' | 'update' | 'delete',
  entityId: string,
  summary: string,
  changes: AuditChange[] = [],
): Promise<void> {
  await log.record({ actor, action, entity: 'subscription', entityId, summary, changes });
}
