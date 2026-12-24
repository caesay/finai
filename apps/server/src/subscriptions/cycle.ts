import type { SubscriptionCycle } from '@finai/shared';

/** Dates here are YYYY-MM-DD and treated as UTC, so no timezone can shift one. */

const DAY_MS = 86_400_000;
const DAYS = { week: 7, month: 365.25 / 12, year: 365.25 };
const PER_YEAR = { week: 52, month: 12, year: 1 };

export function cycleDays({ unit, count }: SubscriptionCycle): number {
  return DAYS[unit] * count;
}

/** How many charges a year brings, which can be less than one. */
export function chargesPerYear({ unit, count }: SubscriptionCycle): number {
  return PER_YEAR[unit] / count;
}

export function daysBetween(from: string, to: string): number {
  return (Date.parse(to.slice(0, 10)) - Date.parse(from.slice(0, 10))) / DAY_MS;
}

/** The 31st plus a month is the last day of a shorter one, as banks do it. */
export function addCycles(date: string, { unit, count }: SubscriptionCycle, times = 1): string {
  const start = new Date(`${date.slice(0, 10)}T00:00:00Z`);
  if (unit === 'week') {
    start.setUTCDate(start.getUTCDate() + 7 * count * times);
    return start.toISOString().slice(0, 10);
  }

  const months = count * times * (unit === 'year' ? 12 : 1);
  const month = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + months, 1));
  const lastDay = new Date(
    Date.UTC(month.getUTCFullYear(), month.getUTCMonth() + 1, 0),
  ).getUTCDate();
  month.setUTCDate(Math.min(start.getUTCDate(), lastDay));
  return month.toISOString().slice(0, 10);
}

/**
 * One cycle after the last payment, which may be in the past if the next one has
 * not come. Without a payment, the date that was entered, moved on to the first
 * one that is not over yet.
 */
export function nextPayment(
  cycle: SubscriptionCycle,
  lastPaymentAt: string | null,
  entered: string | null,
  today: string,
): string | null {
  if (lastPaymentAt !== null) return addCycles(lastPaymentAt, cycle);
  if (entered === null) return null;
  // Counted from the start each time, so that a short month does not stick.
  let times = Math.max(0, Math.floor(daysBetween(entered, today) / cycleDays(cycle)) - 1);
  while (addCycles(entered, cycle, times) < today) times += 1;
  return addCycles(entered, cycle, times);
}

/** Banks and weekends move a charge about, more so the rarer it is. */
export function isOverdue(cycle: SubscriptionCycle, due: string, today: string): boolean {
  const grace = Math.min(14, Math.max(3, cycleDays(cycle) / 4));
  return daysBetween(due, today) > grace;
}
