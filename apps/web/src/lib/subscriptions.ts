import type {
  Subscription,
  SubscriptionCycle,
  SubscriptionMatcher,
  SubscriptionStatus,
} from '@finai/shared';
import { HOME_CURRENCY } from '@finai/shared';

import { formatMoney } from './money.js';

const DAY_MS = 86_400_000;

export const STATUS_LABELS: Record<SubscriptionStatus, string> = {
  suggested: 'suggested',
  live: 'live',
  archived: 'archived',
  dismissed: 'dismissed',
};

/** "Monthly", or "Every 2 months". */
export function describeCycle({ unit, count }: SubscriptionCycle): string {
  if (count !== 1) return `Every ${String(count)} ${unit}s`;
  return { week: 'Weekly', month: 'Monthly', year: 'Yearly' }[unit];
}

/** Puts how payments are recognised in words, besides the pattern. */
export function describeMatcher(
  { minAmountMinor: min, maxAmountMinor: max }: SubscriptionMatcher,
  accountName: string | null,
): string[] {
  const money = (amountMinor: number) => formatMoney(amountMinor, HOME_CURRENCY);
  const amount =
    min !== null && max !== null
      ? min === max
        ? `exactly ${money(min)}`
        : `${money(min)} to ${money(max)}`
      : min !== null
        ? `at least ${money(min)}`
        : max !== null
          ? `at most ${money(max)}`
          : null;

  return [accountName === null ? null : `${accountName} only`, amount].filter(
    (limit) => limit !== null,
  );
}

/** Whole days from today, negative once it is past. */
export function daysUntil(date: string): number {
  const now = new Date();
  const today = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  return Math.round((Date.parse(date.slice(0, 10)) - today) / DAY_MS);
}

export function describeDue(date: string): string {
  const days = daysUntil(date);
  if (days === 0) return 'today';
  const size = Math.abs(days);
  const [count, unit] =
    size < 60
      ? [size, 'day']
      : size < 730
        ? [Math.round(size / 30.4), 'month']
        : [Math.round(size / 365), 'year'];
  const span = `${String(count)} ${unit}${count === 1 ? '' : 's'}`;
  return days > 0 ? `in ${span}` : `${span} ago`;
}

/** What a subscription will charge in the next so many days, in the home currency. */
export function dueWithin(
  { nextPaymentAt, homeAmountMinor, cycle }: Subscription,
  days: number,
): number {
  if (nextPaymentAt === null || homeAmountMinor === null) return 0;
  const first = daysUntil(nextPaymentAt);
  if (first < 0 || first > days) return 0;
  // Only a weekly one comes round more than once in a month.
  const charges = cycle.unit === 'week' ? 1 + Math.floor((days - first) / (7 * cycle.count)) : 1;
  return charges * homeAmountMinor;
}

/** Soonest first, with those that have no date at the end. */
export function byNextPayment(a: Subscription, b: Subscription): number {
  if (a.nextPaymentAt === b.nextPaymentAt) return a.name.localeCompare(b.name);
  if (a.nextPaymentAt === null) return 1;
  if (b.nextPaymentAt === null) return -1;
  return a.nextPaymentAt.localeCompare(b.nextPaymentAt);
}

/** Leaves out any that has no exchange rate. */
export function sumOf(
  subscriptions: Subscription[],
  field: 'homeMonthlyMinor' | 'homeYearlyMinor',
): number {
  return subscriptions.reduce((total, item) => total + (item[field] ?? 0), 0);
}
