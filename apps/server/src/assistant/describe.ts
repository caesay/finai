import type { Decision, Rule, Transaction } from '@finai/shared';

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
    account: `${transaction.accountBank} — ${transaction.accountName}`,
    category: transaction.categoryName,
    byRule: rule?.name,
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
