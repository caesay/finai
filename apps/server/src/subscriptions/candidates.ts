import type { SubscriptionCycle } from '@finai/shared';

import type { RuleSubject } from '../db/repositories/transactions.js';
import { cycleDays, daysBetween } from './cycle.js';
import { canBePayment } from './match.js';

const CYCLES: SubscriptionCycle[] = [
  { unit: 'week', count: 1 },
  { unit: 'week', count: 2 },
  { unit: 'month', count: 1 },
  { unit: 'month', count: 2 },
  { unit: 'month', count: 3 },
  { unit: 'month', count: 6 },
  { unit: 'year', count: 1 },
];

/** Prices rise, and exchange rates move, but one step should not be bigger than this. */
const PRICE_STEP = 1.25;
/** The share of gaps that have to be about one cycle long. */
const REGULARITY = 0.6;

/** Charges by one merchant, of about one size, that come at regular intervals. */
export interface Candidate {
  merchant: string;
  cycle: SubscriptionCycle;
  rows: RuleSubject[];
}

/** One merchant whose charges show no rhythm, in case one of them is a first payment. */
export interface OtherMerchant {
  merchant: string;
  charges: number;
  smallestMinor: number;
  largestMinor: number;
  last: string;
}

/**
 * Works out what might be a subscription from the numbers alone. It errs on the
 * side of too many: the assistant decides, and this only saves it from reading
 * years of transactions to find where to look.
 */
export function findCandidates(rows: RuleSubject[]): {
  candidates: Candidate[];
  others: OtherMerchant[];
} {
  const merchants = new Map<string, RuleSubject[]>();
  for (const row of rows) {
    if (!canBePayment(row) || row.homeAmountMinor === null) continue;
    const key = merchantOf(row.description);
    merchants.set(key, [...(merchants.get(key) ?? []), row]);
  }

  const candidates: Candidate[] = [];
  const others: OtherMerchant[] = [];
  for (const [merchant, charges] of merchants) {
    const left: RuleSubject[] = [];
    for (const group of bySize(charges)) {
      const cycle = rhythmOf(group);
      if (cycle) candidates.push({ merchant, cycle, rows: group });
      else left.push(...group);
    }
    if (left.length === 0) continue;

    const sizes = left.map(sizeOf);
    others.push({
      merchant,
      charges: left.length,
      smallestMinor: Math.min(...sizes),
      largestMinor: Math.max(...sizes),
      last: left.reduce((last, row) => (row.postedAt > last ? row.postedAt : last), ''),
    });
  }
  return { candidates, others };
}

/** The first words of a description, without the numbers and codes that vary. */
export function merchantOf(description: string): string {
  const words = description
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word.length > 1 && !/\d/.test(word));
  return words.slice(0, 2).join(' ') || description.toLowerCase();
}

/** Splits charges wherever the next larger one is a clear step up. Oldest first within each. */
function bySize(rows: RuleSubject[]): RuleSubject[][] {
  const groups: RuleSubject[][] = [];
  let previous = 0;
  for (const row of [...rows].sort((a, b) => sizeOf(a) - sizeOf(b))) {
    const size = sizeOf(row);
    const current = groups.at(-1);
    if (current && size <= previous * PRICE_STEP) current.push(row);
    else groups.push([row]);
    previous = size;
  }
  return groups.map((group) => group.sort((a, b) => a.postedAt.localeCompare(b.postedAt)));
}

function rhythmOf(rows: RuleSubject[]): SubscriptionCycle | null {
  const gaps = rows
    .slice(1)
    .map((row, index) => daysBetween((rows[index] as RuleSubject).postedAt, row.postedAt));
  if (gaps.length === 0) return null;

  let best: { cycle: SubscriptionCycle; share: number } | null = null;
  for (const cycle of CYCLES) {
    const days = cycleDays(cycle);
    const slack = Math.max(2, days * 0.12);
    const share = gaps.filter((gap) => Math.abs(gap - days) <= slack).length / gaps.length;
    if (share >= REGULARITY && share > (best?.share ?? 0)) best = { cycle, share };
  }
  return best?.cycle ?? null;
}

function sizeOf(row: RuleSubject): number {
  return Math.abs(row.homeAmountMinor ?? 0);
}
