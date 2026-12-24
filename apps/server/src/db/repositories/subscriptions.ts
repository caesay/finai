import { randomUUID } from 'node:crypto';

import type {
  CycleUnit,
  Subscription,
  SubscriptionInput,
  SubscriptionPayment,
  SubscriptionStatus,
} from '@finai/shared';
import { and, asc, eq, inArray, ne, sql } from 'drizzle-orm';

import { chargesPerYear, isOverdue, nextPayment } from '../../subscriptions/cycle.js';
import type { Db } from '../client.js';
import { accounts, postings, subscriptionLinks, subscriptions } from '../schema.js';
import { ExchangeRateRepository, homeAmount } from './exchange-rates.js';

export type LinkSource = 'match' | 'user' | 'assistant';

export interface SubscriptionLink {
  subscriptionId: string;
  postingId: string;
  /** 'excluded' is a row the user has said is not a payment for it. */
  state: 'linked' | 'excluded';
  source: LinkSource;
}

/**
 * Subscriptions and which statement lines are payments for them. What a payment
 * says about one, such as when the next is due, is derived each time it is read.
 */
export class SubscriptionRepository {
  private readonly rates: ExchangeRateRepository;

  constructor(private readonly db: Db) {
    this.rates = new ExchangeRateRepository(db);
  }

  /** Newest first. Dismissed ones are included, for not suggesting them again. */
  async list(): Promise<Subscription[]> {
    return this.read();
  }

  async get(id: string): Promise<Subscription | null> {
    const [subscription] = await this.read(id);
    return subscription ?? null;
  }

  async create(
    input: SubscriptionInput,
    origin: { status: 'live' | 'suggested'; reason: string | null; confidence: number | null },
  ): Promise<string> {
    const id = randomUUID();
    const now = new Date().toISOString();
    await this.db
      .insert(subscriptions)
      .values({ ...columns(input), ...origin, id, createdAt: now, updatedAt: now });
    return id;
  }

  async update(id: string, input: SubscriptionInput): Promise<void> {
    await this.db
      .update(subscriptions)
      .set({ ...columns(input), updatedAt: new Date().toISOString() })
      .where(eq(subscriptions.id, id));
  }

  async setStatus(id: string, status: SubscriptionStatus): Promise<void> {
    const now = new Date().toISOString();
    this.db.transaction((tx) => {
      tx.update(subscriptions)
        .set({ status, archivedAt: status === 'archived' ? now : null, updatedAt: now })
        .where(eq(subscriptions.id, id))
        .run();
      // So that its payments are free for something else to claim.
      if (status === 'dismissed') {
        tx.delete(subscriptionLinks).where(eq(subscriptionLinks.subscriptionId, id)).run();
      }
    });
  }

  async delete(id: string): Promise<void> {
    await this.db.delete(subscriptions).where(eq(subscriptions.id, id));
  }

  async links(): Promise<SubscriptionLink[]> {
    return (await this.db.select().from(subscriptionLinks)) as SubscriptionLink[];
  }

  /** Links or excludes one row by hand, taking it from whatever had it before. */
  async setLink(link: SubscriptionLink): Promise<void> {
    this.db.transaction((tx) => {
      if (link.state === 'linked') {
        tx.delete(subscriptionLinks)
          .where(
            and(
              eq(subscriptionLinks.postingId, link.postingId),
              eq(subscriptionLinks.state, 'linked'),
            ),
          )
          .run();
      }
      tx.insert(subscriptionLinks)
        .values(link)
        .onConflictDoUpdate({
          target: [subscriptionLinks.subscriptionId, subscriptionLinks.postingId],
          set: { state: link.state, source: link.source },
        })
        .run();
    });
  }

  /** Replaces everything the matcher linked last time. */
  async replaceMatches(matches: { subscriptionId: string; postingId: string }[]): Promise<void> {
    this.db.transaction((tx) => {
      tx.delete(subscriptionLinks).where(eq(subscriptionLinks.source, 'match')).run();
      for (const match of matches) {
        tx.insert(subscriptionLinks)
          .values({ ...match, state: 'linked', source: 'match' })
          .run();
      }
    });
  }

  async countSuggested(): Promise<number> {
    return this.db.$count(subscriptions, eq(subscriptions.status, 'suggested'));
  }

  private async read(id?: string): Promise<Subscription[]> {
    const rows = await this.db
      .select({
        subscription: subscriptions,
        accountName: sql<string | null>`${accounts.bank} || ' — ' || ${accounts.name}`,
      })
      .from(subscriptions)
      .leftJoin(accounts, eq(accounts.id, subscriptions.accountId))
      .where(id === undefined ? undefined : eq(subscriptions.id, id))
      .orderBy(sql`${subscriptions.createdAt} desc`, sql`subscriptions.rowid desc`);
    if (rows.length === 0) return [];

    const [payments, rates] = await Promise.all([
      this.payments(rows.map((row) => row.subscription.id)),
      this.rates.latest(),
    ]);
    const today = new Date().toISOString().slice(0, 10);

    return rows.map(({ subscription: row, accountName }) => {
      const cycle = { unit: row.cycleUnit as CycleUnit, count: row.cycleCount };
      const status = row.status as SubscriptionStatus;
      const all = payments.get(row.id) ?? [];
      // A refund can be linked by hand, but it is not the last time you paid.
      const charges = all.filter((payment) => payment.amountMinor < 0);
      const lastPayment = charges.at(-1) ?? null;
      const nextPaymentAt = nextPayment(
        cycle,
        lastPayment?.postedAt ?? null,
        row.nextPaymentAt,
        today,
      );
      const rate = rates.get(row.currency);
      const home = rate === undefined ? null : row.amountMinor * rate;
      const yearly = home === null ? null : home * chargesPerYear(cycle);

      return {
        id: row.id,
        name: row.name,
        status,
        amountMinor: row.amountMinor,
        currency: row.currency,
        cycle,
        pattern: row.pattern,
        accountId: row.accountId,
        accountName,
        minAmountMinor: row.minAmountMinor,
        maxAmountMinor: row.maxAmountMinor,
        notes: row.notes,
        homeAmountMinor: home === null ? null : Math.round(home),
        homeMonthlyMinor: yearly === null ? null : Math.round(yearly / 12),
        homeYearlyMinor: yearly === null ? null : Math.round(yearly),
        enteredNextPaymentAt: row.nextPaymentAt,
        nextPaymentAt,
        overdue:
          status === 'live' && nextPaymentAt !== null && isOverdue(cycle, nextPaymentAt, today),
        chargedSinceArchived:
          status === 'archived' &&
          row.archivedAt !== null &&
          lastPayment !== null &&
          lastPayment.postedAt.slice(0, 10) > row.archivedAt.slice(0, 10),
        paymentCount: charges.length,
        lastPayment,
        totalPaidHomeMinor: 0 - all.reduce((sum, item) => sum + (item.homeAmountMinor ?? 0), 0),
        reason: row.reason,
        confidence: row.confidence,
        archivedAt: row.archivedAt,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
      };
    });
  }

  /** Oldest first, by subscription. */
  private async payments(ids: string[]): Promise<Map<string, SubscriptionPayment[]>> {
    const rows = await this.db
      .select({
        subscriptionId: subscriptionLinks.subscriptionId,
        postedAt: sql<string>`${postings.postedAt}`,
        amountMinor: postings.amountMinor,
        currency: accounts.currency,
        homeAmountMinor: homeAmount(postings.amountMinor, accounts.currency, postings.postedAt),
      })
      .from(subscriptionLinks)
      .innerJoin(postings, eq(postings.id, subscriptionLinks.postingId))
      .innerJoin(accounts, eq(accounts.id, postings.accountId))
      .where(
        and(
          inArray(subscriptionLinks.subscriptionId, ids),
          ne(subscriptionLinks.state, 'excluded'),
        ),
      )
      .orderBy(asc(postings.postedAt), asc(postings.id));

    const bySubscription = new Map<string, SubscriptionPayment[]>();
    for (const { subscriptionId, ...payment } of rows) {
      const list = bySubscription.get(subscriptionId) ?? [];
      list.push(payment);
      bySubscription.set(subscriptionId, list);
    }
    return bySubscription;
  }
}

function columns(input: SubscriptionInput) {
  return {
    name: input.name,
    amountMinor: input.amountMinor,
    currency: input.currency,
    cycleUnit: input.cycle.unit,
    cycleCount: input.cycle.count,
    nextPaymentAt: input.nextPaymentAt,
    pattern: input.pattern,
    accountId: input.accountId,
    minAmountMinor: input.minAmountMinor,
    maxAmountMinor: input.maxAmountMinor,
    notes: input.notes,
  };
}
