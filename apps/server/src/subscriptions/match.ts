import type { SubscriptionCycle, SubscriptionMatcher } from '@finai/shared';

import type { RuleSubject } from '../db/repositories/transactions.js';
import { matching } from '../review/matching.js';
import { cycleDays, daysBetween } from './cycle.js';

/** A payment closer to another than this share of the cycle is not the next one. */
const MIN_GAP = 0.5;

export interface Matchable extends SubscriptionMatcher {
  id: string;
  cycle: SubscriptionCycle;
}

/** Everything a payment could be: money that left, and not to yourself. */
export function canBePayment(row: RuleSubject): boolean {
  return row.kind === 'normal' && !row.isTransfer && row.amountMinor < 0;
}

/**
 * The rows a subscription recognises as its payments, oldest first, and those
 * that fit but come too soon after another. The spacing is what keeps a one-off
 * purchase of the same size from the same shop out.
 *
 * `settled` are payments linked by hand, which the others have to keep away from.
 * Throws when the pattern is invalid or too slow.
 */
export function findPayments(
  subscription: Omit<Matchable, 'id'>,
  rows: RuleSubject[],
  settled: RuleSubject[] = [],
): { payments: RuleSubject[]; tooSoon: RuleSubject[] } {
  const { pattern, cycle } = subscription;
  const payments: RuleSubject[] = [];
  const tooSoon: RuleSubject[] = [];
  if (pattern === null) return { payments, tooSoon };

  const minimum = cycleDays(cycle) * MIN_GAP;
  const dates = settled.map((row) => row.postedAt);
  const hits = matching({ ...subscription, pattern, direction: 'out' }, rows.filter(canBePayment));

  for (const row of hits.sort((a, b) => a.postedAt.localeCompare(b.postedAt))) {
    if (dates.some((date) => Math.abs(daysBetween(date, row.postedAt)) < minimum)) {
      tooSoon.push(row);
      continue;
    }
    dates.push(row.postedAt);
    payments.push(row);
  }
  return { payments, tooSoon };
}

/**
 * Shares rows out between subscriptions, which take their pick in the order
 * given. A pattern that fails links nothing rather than stopping the others.
 */
export function assignPayments(
  subscriptions: Matchable[],
  rows: RuleSubject[],
  links: { subscriptionId: string; postingId: string; state: 'linked' | 'excluded' }[],
): { subscriptionId: string; postingId: string }[] {
  const byId = new Map(rows.map((row) => [row.id, row]));
  const taken = new Set(
    links.filter((link) => link.state === 'linked').map((link) => link.postingId),
  );
  const assigned: { subscriptionId: string; postingId: string }[] = [];

  for (const subscription of subscriptions) {
    const own = links.filter((link) => link.subscriptionId === subscription.id);
    const settled = own.flatMap((link) =>
      link.state === 'linked' ? (byId.get(link.postingId) ?? []) : [],
    );
    const excluded = new Set(own.map((link) => link.postingId));
    try {
      const { payments } = findPayments(
        subscription,
        rows.filter((row) => !taken.has(row.id) && !excluded.has(row.id)),
        settled,
      );
      for (const row of payments) {
        taken.add(row.id);
        assigned.push({ subscriptionId: subscription.id, postingId: row.id });
      }
    } catch {
      // Checked before it was saved, so only new data can have made it too slow.
    }
  }
  return assigned;
}
