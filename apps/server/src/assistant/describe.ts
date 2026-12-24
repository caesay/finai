import {
  type Decision,
  HOME_CURRENCY,
  type Rule,
  type Subscription,
  type Transaction,
} from '@finai/shared';

/**
 * How things are shown to the model: names instead of ids where it only reads
 * them, and nothing that is empty. A review sends a hundred transactions at a
 * time, so every field here is paid for a hundred times over.
 */

export function briefTransaction(transaction: Transaction): Record<string, unknown> {
  const { splits, transfer, suggestedTransfer, rule } = transaction;
  return compact({
    id: transaction.id,
    date: transaction.postedAt,
    description: transaction.description,
    notes: transaction.notes,
    amountMinor: transaction.amountMinor,
    currency: transaction.currency,
    homeAmountMinor: transaction.currency === HOME_CURRENCY ? null : transaction.homeAmountMinor,
    account: `${transaction.accountBank} — ${transaction.accountName}`,
    category: transaction.categoryName,
    byRule: rule?.name,
    subscription: transaction.subscription?.name,
    splits:
      splits.length > 1
        ? splits.map((split) => ({
            category: split.categoryName ?? 'uncategorized',
            amountMinor: split.amountMinor,
          }))
        : null,
    transfer: transfer && briefLeg(transfer),
    suggestedTransfer: suggestedTransfer && briefLeg(suggestedTransfer),
    kind: transaction.kind === 'normal' ? null : transaction.kind,
  });
}

export function briefLeg(leg: NonNullable<Transaction['transfer']>): Record<string, unknown> {
  return {
    id: leg.id,
    date: leg.postedAt,
    description: leg.description,
    account: `${leg.accountBank} — ${leg.accountName}`,
    amountMinor: leg.amountMinor,
    currency: leg.currency,
  };
}

export function briefRule(rule: Rule): Record<string, unknown> {
  return compact({
    id: rule.id,
    name: rule.name,
    pattern: rule.pattern,
    note: rule.note,
    direction: rule.direction,
    account: rule.accountName,
    minAmountMinor: rule.minAmountMinor,
    maxAmountMinor: rule.maxAmountMinor,
    category: rule.categoryName,
    transactions: rule.pattern === null ? null : rule.transactionCount,
  });
}

export function briefSubscription(subscription: Subscription): Record<string, unknown> {
  const { cycle, lastPayment } = subscription;
  return compact({
    id: subscription.id,
    name: subscription.name,
    status: subscription.status,
    amountMinor: subscription.amountMinor,
    currency: subscription.currency,
    cycle: `every ${String(cycle.count)} ${cycle.unit}`,
    pattern: subscription.pattern,
    account: subscription.accountName,
    minAmountMinor: subscription.minAmountMinor,
    maxAmountMinor: subscription.maxAmountMinor,
    payments: subscription.paymentCount,
    lastPayment: lastPayment && {
      date: lastPayment.postedAt.slice(0, 10),
      amountMinor: 0 - lastPayment.amountMinor,
      currency: lastPayment.currency,
    },
    nextPayment: subscription.nextPaymentAt,
    overdue: subscription.overdue || null,
    chargedSinceArchived: subscription.chargedSinceArchived || null,
    homeMonthlyMinor: subscription.homeMonthlyMinor,
    notes: subscription.notes,
  });
}

export function briefDecision(decision: Decision): Record<string, unknown> {
  return compact({
    id: decision.id,
    madeAt: decision.createdAt,
    kind: decision.kind,
    status: decision.status,
    confidence: decision.confidence,
    summary: decision.summary,
    reason: decision.reason,
    note: decision.note,
    ruleId: decision.ruleId,
    pattern: decision.rule?.pattern,
    minAmountMinor: decision.rule?.minAmountMinor,
    maxAmountMinor: decision.rule?.maxAmountMinor,
    transactionCount: decision.transactionCount,
    transactions: decision.transactions.map((item) =>
      compact({
        id: item.id,
        date: item.postedAt,
        description: item.description,
        amountMinor: item.amountMinor,
        currency: item.currency,
        account: `${item.accountBank} — ${item.accountName}`,
        from: item.from,
        to: item.to,
      }),
    ),
  });
}

function compact(value: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(value).filter(([, item]) => item !== null && item !== undefined),
  );
}
