/**
 * Subscriptions: anything that charges again by itself.
 *
 * A subscription recognises its own payments by what the bank wrote, the size of
 * the amount and how long it is since the last one, because one merchant can sell
 * several subscriptions and ordinary things besides.
 */

export type CycleUnit = 'week' | 'month' | 'year';

/** Charged every `count` units: two months is `{ unit: 'month', count: 2 }`. */
export interface SubscriptionCycle {
  unit: CycleUnit;
  count: number;
}

/**
 * 'suggested' is the assistant's idea and waits for an answer. 'dismissed' is a
 * suggestion that was turned down, kept only so that it is not made again.
 */
export type SubscriptionStatus = 'suggested' | 'live' | 'archived' | 'dismissed';

/** How payments are recognised. All of it has to fit. */
export interface SubscriptionMatcher {
  /**
   * A regular expression tested against the description and the notes, ignoring
   * case. null links nothing by itself; payments are then linked by hand.
   */
  pattern: string | null;
  /** null matches every account. */
  accountId: string | null;
  /** Inclusive limits on the size of the payment in HOME_CURRENCY. null is no limit. */
  minAmountMinor: number | null;
  maxAmountMinor: number | null;
}

export interface SubscriptionInput extends SubscriptionMatcher {
  name: string;
  /** What each charge costs, in the currency it is billed in. Always positive. */
  amountMinor: number;
  currency: string;
  cycle: SubscriptionCycle;
  /** YYYY-MM-DD. Only used until the first payment is linked. */
  nextPaymentAt: string | null;
  notes: string | null;
}

export interface SubscriptionPayment {
  postedAt: string;
  amountMinor: number;
  currency: string;
  homeAmountMinor: number | null;
}

export interface Subscription extends Omit<SubscriptionInput, 'nextPaymentAt'> {
  id: string;
  status: SubscriptionStatus;
  accountName: string | null;
  /** One charge in HOME_CURRENCY at the latest rate. null when there is no rate. */
  homeAmountMinor: number | null;
  /** The cost spread evenly over months and years, in HOME_CURRENCY. */
  homeMonthlyMinor: number | null;
  homeYearlyMinor: number | null;
  /** As entered; see SubscriptionInput. */
  enteredNextPaymentAt: string | null;
  /** When the next charge is due, from the last payment where there is one. Can be past. */
  nextPaymentAt: string | null;
  /** Live, but the payment that was due has not turned up. */
  overdue: boolean;
  /** Archived, but charged again since. */
  chargedSinceArchived: boolean;
  paymentCount: number;
  lastPayment: SubscriptionPayment | null;
  totalPaidHomeMinor: number;
  /** Why the assistant suggested it, and how sure it was. null when you added it. */
  reason: string | null;
  confidence: number | null;
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/** What a transaction says about the subscription it belongs to. */
export interface TransactionSubscription {
  id: string;
  name: string;
  status: SubscriptionStatus;
}

/** What a matcher would link, for checking it before saving. */
export interface SubscriptionPreviewRequest extends SubscriptionMatcher {
  cycle: SubscriptionCycle;
  /** The subscription being edited, whose payments are its own to match again. */
  subscriptionId?: string;
}

export interface SubscriptionPreviewRow extends SubscriptionPayment {
  id: string;
  description: string;
  accountBank: string;
  accountName: string;
  /** 'too-soon' fits, but comes too soon after another payment to be the next one. */
  outcome: 'link' | 'too-soon' | 'other-subscription';
}

export interface SubscriptionPreview {
  /** Newest first, up to 100. */
  rows: SubscriptionPreviewRow[];
  linkCount: number;
}
