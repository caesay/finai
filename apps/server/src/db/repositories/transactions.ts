import { randomUUID } from 'node:crypto';

import type {
  SubscriptionStatus,
  Transaction,
  TransactionInput,
  TransactionPage,
  TransactionQuery,
  TransactionSplit,
  TransactionSplitInput,
  TransactionTotals,
  TransferLeg,
} from '@finai/shared';
import {
  and,
  asc,
  count,
  desc,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  lte,
  ne,
  or,
  sql,
  type SQL,
} from 'drizzle-orm';
import { alias } from 'drizzle-orm/sqlite-core';

import type { Db } from '../client.js';
import {
  accounts,
  categories,
  dismissedTransfers,
  postings,
  reviewQueue,
  rules,
  subscriptionLinks,
  subscriptions,
  transactions,
} from '../schema.js';
import { homeAmount, rateOn } from './exchange-rates.js';

const DEFAULT_PAGE_SIZE = 25;
const MAX_PAGE_SIZE = 200;

/** Banks rarely take longer than this to show both halves of a transfer. */
const SUGGESTED_TRANSFER_DAYS = 4;
/** How far apart two rows can be and still be offered when pairing by hand. */
const TRANSFER_CANDIDATE_DAYS = 30;
/**
 * Money exchanged on the way never cancels out exactly, so the two halves are
 * compared in the home currency: closely to suggest a pair, loosely to allow one.
 */
const SUGGESTED_EXCHANGE_DAYS = 2;
const SUGGESTED_EXCHANGE_TOLERANCE = 0.03;
const EXCHANGE_TOLERANCE = 0.1;
/** Allowed on top, because the smallest amounts are mostly rounding. */
const EXCHANGE_ROUNDING_MINOR = 5;

/** The other account's posting, present only when the transaction is a transfer. */
const other = alias(postings, 'other');
const otherAccount = alias(accounts, 'other_account');

type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];
type NewPosting = Omit<typeof postings.$inferInsert, 'transactionId'>;

/** What a transaction's money was for, in enough detail to put it back. */
export interface CategoryState {
  splits: TransactionSplitInput[];
  ruleId: string | null;
}

/** The parts of a transaction a rule looks at, cheap enough to load for all of them. */
export interface RuleSubject {
  id: string;
  accountId: string;
  accountBank: string;
  accountName: string;
  currency: string;
  postedAt: string;
  description: string;
  notes: string | null;
  amountMinor: number;
  /** In HOME_CURRENCY. null while the exchange rate is unknown. */
  homeAmountMinor: number | null;
  kind: string;
  isTransfer: boolean;
  splitCount: number;
  /** null for a split or a transfer as well as for an uncategorized row. */
  categoryId: string | null;
  categoryName: string | null;
  ruleId: string | null;
}

/** A change that would leave the books unbalanced. Fastify answers it with a 400. */
export class LedgerError extends Error {
  readonly statusCode = 400;
}

/**
 * The ledger. Callers see statement lines — one account posting each, with
 * whatever balances it attached — and this is the only place that knows about
 * the postings underneath and keeps every transaction summing to zero.
 */
export class TransactionRepository {
  constructor(private readonly db: Db) {}

  async list(query: TransactionQuery = {}): Promise<TransactionPage> {
    const page = Math.max(1, query.page ?? 1);
    const pageSize = Math.min(MAX_PAGE_SIZE, Math.max(1, query.pageSize ?? DEFAULT_PAGE_SIZE));
    const where = buildWhere(query);
    const counted = countedAmount(query);

    const [rows, [totalRow], [totalsRow]] = await Promise.all([
      this.statementLines()
        .where(where)
        .orderBy(...buildOrder(query))
        .limit(pageSize)
        .offset((page - 1) * pageSize),

      this.db
        .select({ value: count() })
        .from(postings)
        .innerJoin(transactions, eq(transactions.id, postings.transactionId))
        .innerJoin(accounts, eq(accounts.id, postings.accountId))
        .leftJoin(other, isOtherLeg)
        .where(where),

      this.db
        .select({
          inMinor: sql<number>`coalesce(sum(max(${counted}, 0)), 0)`,
          outMinor: sql<number>`coalesce(sum(min(${counted}, 0)), 0)`,
          unconvertedCount: sql<number>`coalesce(sum(${counted} is null), 0)`,
        })
        .from(postings)
        .innerJoin(transactions, eq(transactions.id, postings.transactionId))
        .innerJoin(accounts, eq(accounts.id, postings.accountId))
        .leftJoin(other, isOtherLeg)
        .where(where),
    ]);

    const total = Number(totalRow?.value ?? 0);
    const totals: TransactionTotals = {
      inMinor: Number(totalsRow?.inMinor ?? 0),
      outMinor: Number(totalsRow?.outMinor ?? 0),
      netMinor: Number(totalsRow?.inMinor ?? 0) + Number(totalsRow?.outMinor ?? 0),
      unconvertedCount: Number(totalsRow?.unconvertedCount ?? 0),
    };

    return {
      items: await this.hydrate(rows),
      page,
      pageSize,
      total,
      totalPages: Math.max(1, Math.ceil(total / pageSize)),
      totals,
    };
  }

  async get(id: string): Promise<Transaction | null> {
    const rows = await this.statementLines().where(eq(postings.id, id)).limit(1);
    const [transaction] = await this.hydrate(rows);
    return transaction ?? null;
  }

  async getMany(ids: string[]): Promise<Transaction[]> {
    if (ids.length === 0) return [];
    const rows = await this.statementLines()
      .where(inArray(postings.id, ids))
      .orderBy(asc(postings.postedAt), asc(postings.id));
    return this.hydrate(rows);
  }

  /** With `review`, the assistant is asked to look at it; see review/reviewer.ts. */
  async create(input: TransactionInput, options?: { review: boolean }): Promise<Transaction> {
    const id = randomUUID();
    const splits = input.splits ?? [
      { categoryId: input.categoryId ?? null, amountMinor: input.amountMinor },
    ];

    this.db.transaction((tx) => {
      insertTransaction(tx, input.kind ?? 'normal', [
        {
          id,
          accountId: input.accountId,
          amountMinor: input.amountMinor,
          postedAt: input.postedAt,
          description: input.description,
          notes: input.notes ?? null,
          externalId: input.externalId ?? null,
          statementBalanceMinor: input.statementBalanceMinor ?? null,
        },
        ...splits.map((split) => toCategoryPosting(split)),
      ]);
      if (options?.review) tx.insert(reviewQueue).values({ postingId: id }).run();
    });

    const created = await this.get(id);
    if (!created) throw new Error('Transaction disappeared immediately after creation');
    return created;
  }

  async update(
    id: string,
    input: Partial<Omit<TransactionInput, 'accountId'>>,
  ): Promise<Transaction | null> {
    const existing = await this.get(id);
    if (!existing) return null;

    const amountMinor = input.amountMinor ?? existing.amountMinor;
    const splits = resplit(existing, input, amountMinor);

    this.db.transaction((tx) => {
      const transactionId = transactionOf(tx, id);

      tx.update(postings)
        .set({
          amountMinor,
          postedAt: input.postedAt ?? existing.postedAt,
          description: input.description ?? existing.description,
          notes: input.notes === undefined ? existing.notes : input.notes,
          externalId: input.externalId === undefined ? existing.externalId : input.externalId,
          statementBalanceMinor:
            input.statementBalanceMinor === undefined
              ? existing.statementBalanceMinor
              : input.statementBalanceMinor,
        })
        .where(eq(postings.id, id))
        .run();

      if (splits) replaceCategories(tx, transactionId, splits);

      tx.update(transactions)
        .set({ kind: input.kind ?? existing.kind, updatedAt: new Date().toISOString() })
        .where(eq(transactions.id, transactionId))
        .run();

      assertBalanced(tx, transactionId);
    });

    return this.get(id);
  }

  /** Sets what the money was for, and which rule said so if one did. */
  async setCategory(id: string, state: CategoryState): Promise<void> {
    this.db.transaction((tx) => {
      const transactionId = transactionOf(tx, id);
      if (accountPostings(tx, transactionId) > 1) {
        throw new LedgerError('That is a transfer between two accounts, which has no category.');
      }
      replaceCategories(tx, transactionId, state.splits, state.ruleId);
      touch(tx, transactionId);
      assertBalanced(tx, transactionId);
    });
  }

  /** What rules are matched against: the given rows, or every one there is. */
  async ruleSubjects(ids?: string[]): Promise<RuleSubject[]> {
    if (ids?.length === 0) return [];

    const share = alias(postings, 'share');
    const rows = await this.db
      .select({
        id: postings.id,
        accountId: accounts.id,
        accountBank: accounts.bank,
        accountName: accounts.name,
        currency: accounts.currency,
        postedAt: sql<string>`${postings.postedAt}`,
        description: sql<string>`${postings.description}`,
        notes: postings.notes,
        amountMinor: postings.amountMinor,
        homeAmountMinor: lineHomeAmount,
        kind: transactions.kind,
        splitCount: count(share.id),
        categoryId: sql<string | null>`min(${share.categoryId})`,
        categoryName: sql<string | null>`min(${categories.name})`,
        ruleId: sql<string | null>`min(${share.ruleId})`,
      })
      .from(postings)
      .innerJoin(transactions, eq(transactions.id, postings.transactionId))
      .innerJoin(accounts, eq(accounts.id, postings.accountId))
      .leftJoin(
        share,
        and(eq(share.transactionId, postings.transactionId), isNull(share.accountId)),
      )
      .leftJoin(categories, eq(categories.id, share.categoryId))
      .where(ids ? inArray(postings.id, ids) : undefined)
      .groupBy(postings.id)
      .orderBy(desc(postings.postedAt), desc(postings.id));

    return rows.map((row) => ({
      ...row,
      // Every transaction that is not a transfer has at least one of these.
      isTransfer: row.splitCount === 0,
      ...(row.splitCount > 1 ? { categoryId: null, categoryName: null, ruleId: null } : {}),
    }));
  }

  async delete(id: string): Promise<boolean> {
    const existing = await this.get(id);
    if (!existing) return false;

    this.db.transaction((tx) => {
      const transactionId = transactionOf(tx, id);

      if (existing.transfer) {
        // The other account's half still happened.
        releaseLegs(tx, eq(postings.id, id));
        assertBalanced(tx, transactionId);
      } else {
        tx.delete(transactions).where(eq(transactions.id, transactionId)).run();
      }
    });

    return true;
  }

  /** Rows in other accounts that could be the other half, nearest date first. */
  async transferCandidates(id: string): Promise<TransferLeg[]> {
    const existing = await this.get(id);
    if (!existing || existing.transfer) return [];

    const distance = sql<number>`abs(julianday(${postings.postedAt}) - julianday(${existing.postedAt}))`;

    const rows = await this.db
      .select(legSelection)
      .from(postings)
      .innerJoin(transactions, eq(transactions.id, postings.transactionId))
      .innerJoin(accounts, eq(accounts.id, postings.accountId))
      .leftJoin(other, isOtherLeg)
      .where(
        and(
          ne(postings.accountId, existing.accountId),
          or(
            and(
              eq(accounts.currency, existing.currency),
              eq(postings.amountMinor, negate(existing.amountMinor)),
            ),
            and(
              ne(accounts.currency, existing.currency),
              sql`${postings.amountMinor} * ${existing.amountMinor} < 0`,
              cancelsOut(lineHomeAmount, sql`${existing.homeAmountMinor}`, EXCHANGE_TOLERANCE),
            ),
          ),
          eq(transactions.kind, 'normal'),
          isNull(other.id),
          sql`${distance} <= ${TRANSFER_CANDIDATE_DAYS}`,
        ),
      )
      .orderBy(distance, asc(postings.id))
      .limit(50);

    return rows.map(toLeg);
  }

  /** Turns two statement lines into one transfer. Any categories they had go. */
  async pairTransfer(id: string, otherId: string): Promise<Transaction> {
    const [from, to] = await Promise.all([this.get(id), this.get(otherId)]);
    if (!from || !to) throw new LedgerError('One of those transactions no longer exists');
    if (from.transfer || to.transfer) {
      throw new LedgerError('One of those transactions is already part of a transfer');
    }
    if (from.accountId === to.accountId) {
      throw new LedgerError('A transfer has to be between two different accounts');
    }
    if (!canPair(from, to)) {
      throw new LedgerError('The two halves of a transfer have to cancel each other out');
    }
    if (from.kind !== 'normal' || to.kind !== 'normal') {
      throw new LedgerError('A balance adjustment cannot be part of a transfer');
    }

    this.db.transaction((tx) => {
      const kept = transactionOf(tx, id);
      const absorbed = transactionOf(tx, otherId);

      tx.delete(postings)
        .where(and(eq(postings.transactionId, kept), isNull(postings.accountId)))
        .run();
      tx.update(postings).set({ transactionId: kept }).where(eq(postings.id, otherId)).run();
      tx.delete(transactions).where(eq(transactions.id, absorbed)).run();
      // Moving your own money is not a payment to anybody.
      tx.delete(subscriptionLinks)
        .where(inArray(subscriptionLinks.postingId, [id, otherId]))
        .run();

      touch(tx, kept);
      assertBalanced(tx, kept);
    });

    return (await this.get(id)) as Transaction;
  }

  /** Splits a transfer back into two statement lines, both uncategorized. */
  async unpairTransfer(id: string): Promise<Transaction | null> {
    const existing = await this.get(id);
    if (!existing) return null;
    const { transfer } = existing;
    if (!transfer) throw new LedgerError('That transaction is not a transfer');

    this.db.transaction((tx) => {
      const kept = transactionOf(tx, id);
      const separated = insertTransactionRow(tx, 'normal');

      tx.update(postings)
        .set({ transactionId: separated })
        .where(eq(postings.id, transfer.id))
        .run();
      replaceCategories(tx, kept, [{ categoryId: null, amountMinor: existing.amountMinor }]);
      replaceCategories(tx, separated, [{ categoryId: null, amountMinor: transfer.amountMinor }]);

      touch(tx, kept);
      assertBalanced(tx, kept);
      assertBalanced(tx, separated);
    });

    return this.get(id);
  }

  /** Stops two rows being suggested as a transfer. They can still be paired by hand. */
  async dismissTransfer(id: string, otherId: string): Promise<void> {
    const [postingA, postingB] = [id, otherId].sort() as [string, string];
    await this.db.insert(dismissedTransfers).values({ postingA, postingB }).onConflictDoNothing();
  }

  async isDismissed(id: string, otherId: string): Promise<boolean> {
    const rows = await this.db.select().from(dismissedTransfers).where(dismissedPair(id, otherId));
    return rows.length > 0;
  }

  async undismissTransfer(id: string, otherId: string): Promise<void> {
    await this.db.delete(dismissedTransfers).where(dismissedPair(id, otherId));
  }

  /** Returns the ids that already exist for the given account, for import dedupe. */
  async findExternalIds(accountId: string, externalIds: string[]): Promise<Set<string>> {
    if (externalIds.length === 0) return new Set();

    const rows = await this.db
      .select({ externalId: postings.externalId })
      .from(postings)
      .where(eq(postings.accountId, accountId));

    const wanted = new Set(externalIds);
    return new Set(
      rows
        .map((row) => row.externalId)
        .filter((value): value is string => value !== null && wanted.has(value)),
    );
  }

  /**
   * The newest date already held on an account, or null when it holds nothing.
   * A connection sync starts here so it never reaches back over history you
   * already have.
   */
  async latestPostedAt(accountId: string): Promise<string | null> {
    const rows = await this.db
      .select({ postedAt: sql<string | null>`max(${postings.postedAt})` })
      .from(postings)
      .where(eq(postings.accountId, accountId))
      .limit(1);

    return rows[0]?.postedAt ?? null;
  }

  private statementLines() {
    return this.db
      .select({
        ...legSelection,
        transactionId: postings.transactionId,
        exchangeRate: lineRate,
        homeAmountMinor: lineHomeAmount,
        externalId: postings.externalId,
        notes: postings.notes,
        statementBalanceMinor: postings.statementBalanceMinor,
        kind: transactions.kind,
        createdAt: transactions.createdAt,
        updatedAt: transactions.updatedAt,
        transferId: other.id,
        transferAccountId: other.accountId,
        transferAccountName: otherAccount.name,
        transferAccountBank: otherAccount.bank,
        transferPostedAt: other.postedAt,
        transferDescription: other.description,
        transferAmountMinor: other.amountMinor,
        transferCurrency: otherAccount.currency,
        suggestedId: suggestedTransfer,
      })
      .from(postings)
      .innerJoin(transactions, eq(transactions.id, postings.transactionId))
      .innerJoin(accounts, eq(accounts.id, postings.accountId))
      .leftJoin(other, isOtherLeg)
      .leftJoin(otherAccount, eq(otherAccount.id, other.accountId))
      .$dynamic();
  }

  /** Attaches what balances each row: its categories, and any suggested pairing. */
  private async hydrate(rows: Row[]): Promise<Transaction[]> {
    if (rows.length === 0) return [];

    const suggestedIds = rows.map((row) => row.suggestedId).filter((id) => id !== null);

    const [splitRows, suggestedRows, subscriptionRows] = await Promise.all([
      this.db
        .select({
          transactionId: postings.transactionId,
          categoryId: postings.categoryId,
          categoryName: categories.name,
          categoryColor: categories.color,
          amountMinor: postings.amountMinor,
          ruleId: rules.id,
          ruleName: rules.name,
        })
        .from(postings)
        .leftJoin(categories, eq(categories.id, postings.categoryId))
        .leftJoin(rules, eq(rules.id, postings.ruleId))
        .where(
          and(
            inArray(
              postings.transactionId,
              rows.map((row) => row.transactionId),
            ),
            isNull(postings.accountId),
          ),
        )
        .orderBy(desc(sql`abs(${postings.amountMinor})`), asc(postings.id)),

      suggestedIds.length === 0
        ? Promise.resolve([])
        : this.db
            .select(legSelection)
            .from(postings)
            .innerJoin(accounts, eq(accounts.id, postings.accountId))
            .where(inArray(postings.id, suggestedIds)),

      this.db
        .select({
          postingId: subscriptionLinks.postingId,
          id: subscriptions.id,
          name: subscriptions.name,
          status: subscriptions.status,
        })
        .from(subscriptionLinks)
        .innerJoin(subscriptions, eq(subscriptions.id, subscriptionLinks.subscriptionId))
        .where(
          and(
            eq(subscriptionLinks.state, 'linked'),
            inArray(
              subscriptionLinks.postingId,
              rows.map((row) => row.id),
            ),
          ),
        ),
    ]);

    const paymentsFor = new Map(
      subscriptionRows.map(({ postingId, status, ...subscription }) => [
        postingId,
        { ...subscription, status: status as SubscriptionStatus },
      ]),
    );

    const splits = new Map<string, TransactionSplit[]>();
    const chosenBy = new Map<string, Transaction['rule']>();
    for (const { transactionId, amountMinor, ruleId, ruleName, ...category } of splitRows) {
      if (ruleId !== null) chosenBy.set(transactionId, { id: ruleId, name: ruleName ?? '' });
      const list = splits.get(transactionId) ?? [];
      list.push({ ...category, amountMinor: negate(amountMinor) });
      splits.set(transactionId, list);
    }

    const suggested = new Map(suggestedRows.map((row) => [row.id, toLeg(row)]));

    return rows.map((row) =>
      toTransaction(
        row,
        splits.get(row.transactionId) ?? [],
        row.suggestedId === null ? null : (suggested.get(row.suggestedId) ?? null),
        chosenBy.get(row.transactionId) ?? null,
        paymentsFor.get(row.id) ?? null,
      ),
    );
  }
}

/* ---------- writing postings ---------- */

/** Avoids -0, which JSON and SQLite each treat in their own way. */
function negate(amountMinor: number): number {
  return 0 - amountMinor;
}

function toCategoryPosting(split: TransactionSplitInput, ruleId: string | null = null): NewPosting {
  return {
    id: randomUUID(),
    categoryId: split.categoryId,
    ruleId,
    amountMinor: negate(split.amountMinor),
  };
}

function insertTransactionRow(tx: Tx, kind: string): string {
  const id = randomUUID();
  const now = new Date().toISOString();
  tx.insert(transactions).values({ id, kind, createdAt: now, updatedAt: now }).run();
  return id;
}

function insertTransaction(tx: Tx, kind: string, legs: NewPosting[]): void {
  const transactionId = insertTransactionRow(tx, kind);
  tx.insert(postings)
    .values(legs.map((leg) => ({ ...leg, transactionId })))
    .run();
  assertBalanced(tx, transactionId);
}

function accountPostings(tx: Tx, transactionId: string): number {
  const row = tx
    .select({ value: count() })
    .from(postings)
    .where(and(eq(postings.transactionId, transactionId), isNotNull(postings.accountId)))
    .get();
  return row?.value ?? 0;
}

function dismissedPair(id: string, otherId: string): SQL | undefined {
  const [postingA, postingB] = [id, otherId].sort() as [string, string];
  return and(eq(dismissedTransfers.postingA, postingA), eq(dismissedTransfers.postingB, postingB));
}

function replaceCategories(
  tx: Tx,
  transactionId: string,
  splits: TransactionSplitInput[],
  ruleId: string | null = null,
): void {
  tx.delete(postings)
    .where(and(eq(postings.transactionId, transactionId), isNull(postings.accountId)))
    .run();
  tx.insert(postings)
    .values(splits.map((split) => ({ ...toCategoryPosting(split, ruleId), transactionId })))
    .run();
}

/**
 * Turns account postings into uncategorized ones, keeping their amounts. Used on
 * one half of a transfer when it goes away, so the other half stays balanced and
 * shows up as something to categorize. The amount comes from that other half,
 * because the money may have been exchanged on the way.
 */
export function releaseLegs(tx: Tx, where: SQL | undefined): void {
  tx.update(postings)
    .set({
      accountId: null,
      amountMinor: sql`coalesce((
        select -kept.amount_minor from postings kept
        where kept.transaction_id = "postings"."transaction_id"
          and kept.account_id is not null and kept.id <> "postings"."id"
      ), ${postings.amountMinor})`,
      postedAt: null,
      description: null,
      notes: null,
      externalId: null,
      statementBalanceMinor: null,
    })
    .where(where)
    .run();
}

function touch(tx: Tx, transactionId: string): void {
  tx.update(transactions)
    .set({ updatedAt: new Date().toISOString() })
    .where(eq(transactions.id, transactionId))
    .run();
}

function transactionOf(tx: Tx, postingId: string): string {
  const row = tx
    .select({ transactionId: postings.transactionId })
    .from(postings)
    .where(eq(postings.id, postingId))
    .get();
  if (!row) throw new LedgerError('That transaction no longer exists');
  return row.transactionId;
}

/**
 * Whether two rows can be one transfer. In one currency they have to cancel out
 * exactly. Between two, only as well as an exchange does, when the rates to
 * judge that by are known.
 */
function canPair(from: Transaction, to: Transaction): boolean {
  if (from.currency === to.currency) return from.amountMinor + to.amountMinor === 0;
  if (from.amountMinor * to.amountMinor >= 0) return false;
  if (from.homeAmountMinor === null || to.homeAmountMinor === null) return true;
  return (
    Math.abs(from.homeAmountMinor + to.homeAmountMinor) <=
    Math.abs(from.homeAmountMinor) * EXCHANGE_TOLERANCE + EXCHANGE_ROUNDING_MINOR
  );
}

/**
 * Runs inside the write, so throwing here undoes it. The one thing that does not
 * sum to zero is a transfer between two currencies, where each amount is in its
 * own; those only have to go in opposite directions.
 */
function assertBalanced(tx: Tx, transactionId: string): void {
  const legs = tx
    .select({ currency: accounts.currency, amountMinor: postings.amountMinor })
    .from(postings)
    .innerJoin(accounts, eq(accounts.id, postings.accountId))
    .where(eq(postings.transactionId, transactionId))
    .all();
  const [from, to] = legs;
  if (from && to && from.currency !== to.currency) {
    if (from.amountMinor * to.amountMinor < 0) return;
    throw new LedgerError('The two halves of a transfer have to go in opposite directions');
  }

  const row = tx
    .select({ total: sql<number>`coalesce(sum(${postings.amountMinor}), 0)` })
    .from(postings)
    .where(eq(postings.transactionId, transactionId))
    .get();
  if (row?.total !== 0) {
    throw new LedgerError('The split amounts have to add up to the transaction amount');
  }
}

/** The categories an update leaves behind, or null when it does not touch them. */
function resplit(
  existing: Transaction,
  input: Partial<TransactionInput>,
  amountMinor: number,
): TransactionSplitInput[] | null {
  const amountChanged = amountMinor !== existing.amountMinor;
  if (input.splits === undefined && input.categoryId === undefined && !amountChanged) return null;

  if (existing.transfer) {
    throw new LedgerError('That is a transfer between two accounts. Unpair it to change this.');
  }

  if (input.splits !== undefined) {
    if (input.splits.length === 0) throw new LedgerError('A split needs at least one category');
    return input.splits;
  }
  if (input.categoryId !== undefined) return [{ categoryId: input.categoryId, amountMinor }];
  if (existing.splits.length > 1) {
    throw new LedgerError('That transaction is split. Give the new split along with the amount.');
  }
  return [{ categoryId: existing.categoryId, amountMinor }];
}

/* ---------- reading them back ---------- */

const isOtherLeg = and(
  eq(other.transactionId, postings.transactionId),
  isNotNull(other.accountId),
  ne(other.id, postings.id),
);

const legSelection = {
  id: postings.id,
  accountId: accounts.id,
  accountName: accounts.name,
  accountBank: accounts.bank,
  // Always set on an account's posting; the table has a CHECK for it.
  postedAt: sql<string>`${postings.postedAt}`,
  description: sql<string>`${postings.description}`,
  amountMinor: postings.amountMinor,
  currency: accounts.currency,
};

const lineRate = rateOn(accounts.currency, postings.postedAt);
const lineHomeAmount = homeAmount(postings.amountMinor, accounts.currency, postings.postedAt);

/** Whether two home amounts are opposites, give or take a share of the second. */
function cancelsOut(first: SQL, second: SQL, tolerance: number): SQL {
  return sql`abs(${first} + ${second})
    <= abs(${second}) * ${tolerance} + ${EXCHANGE_ROUNDING_MINOR}`;
}

/** A row that could still be paired with this one, and has not been turned down. */
const isFree = sql`candidate_transaction.kind = 'normal'
      and not exists (
        select 1 from postings paired
        where paired.transaction_id = candidate.transaction_id
          and paired.account_id is not null
          and paired.id <> candidate.id
      )
      and not exists (
        select 1 from dismissed_transfers dismissed
        where dismissed.posting_a = min(candidate.id, ${postings.id})
          and dismissed.posting_b = max(candidate.id, ${postings.id})
      )`;

const candidateHomeAmount = homeAmount(
  sql`candidate.amount_minor`,
  sql`candidate_account.currency`,
  sql`candidate.posted_at`,
);

/**
 * The nearest unpaired row that would cancel this one out: another account, the
 * same currency, the opposite amount, a few days apart, not already dismissed.
 * Failing that, the closest one that looks like the other side of an exchange.
 */
const suggestedTransfer = sql<string | null>`(
  case when ${transactions.kind} = 'normal' and ${other.id} is null and ${postings.amountMinor} <> 0
  then coalesce((
    select candidate.id
    from postings candidate
    inner join transactions candidate_transaction
      on candidate_transaction.id = candidate.transaction_id
    inner join accounts candidate_account on candidate_account.id = candidate.account_id
    where candidate.amount_minor = -${postings.amountMinor}
      and candidate.account_id <> ${postings.accountId}
      and candidate_account.currency = ${accounts.currency}
      and abs(julianday(candidate.posted_at) - julianday(${postings.postedAt}))
        <= ${SUGGESTED_TRANSFER_DAYS}
      and ${isFree}
    order by abs(julianday(candidate.posted_at) - julianday(${postings.postedAt})), candidate.id
    limit 1
  ), (
    select candidate.id
    from accounts candidate_account
    -- A cross join fixes the order: few accounts, then a few days of each.
    cross join postings candidate
    inner join transactions candidate_transaction
      on candidate_transaction.id = candidate.transaction_id
    where candidate.account_id = candidate_account.id
      and candidate.posted_at >= date(${postings.postedAt}, ${`-${String(SUGGESTED_EXCHANGE_DAYS)} days`})
      and candidate.posted_at < date(${postings.postedAt}, ${`+${String(SUGGESTED_EXCHANGE_DAYS + 1)} days`})
      and candidate_account.currency <> ${accounts.currency}
      and candidate.amount_minor * ${postings.amountMinor} < 0
      and ${cancelsOut(candidateHomeAmount, lineHomeAmount, SUGGESTED_EXCHANGE_TOLERANCE)}
      and ${isFree}
    order by abs(${candidateHomeAmount} + ${lineHomeAmount}), candidate.id
    limit 1
  )) end
)`;

interface LegRow {
  id: string;
  accountId: string;
  accountName: string;
  accountBank: string;
  postedAt: string;
  description: string;
  amountMinor: number;
  currency: string;
}

interface Row extends LegRow {
  transactionId: string;
  exchangeRate: number | null;
  homeAmountMinor: number | null;
  externalId: string | null;
  notes: string | null;
  statementBalanceMinor: number | null;
  kind: string;
  createdAt: string;
  updatedAt: string;
  transferId: string | null;
  transferAccountId: string | null;
  transferAccountName: string | null;
  transferAccountBank: string | null;
  transferPostedAt: string | null;
  transferDescription: string | null;
  transferAmountMinor: number | null;
  transferCurrency: string | null;
  suggestedId: string | null;
}

function toLeg(row: LegRow): TransferLeg {
  return {
    id: row.id,
    accountId: row.accountId,
    accountName: row.accountName,
    accountBank: row.accountBank,
    postedAt: row.postedAt,
    description: row.description,
    amountMinor: row.amountMinor,
    currency: row.currency,
  };
}

function toTransaction(
  row: Row,
  splits: TransactionSplit[],
  suggestedTransferLeg: TransferLeg | null,
  rule: Transaction['rule'],
  subscription: Transaction['subscription'],
): Transaction {
  const only = splits.length === 1 ? splits[0] : undefined;

  return {
    ...toLeg(row),
    exchangeRate: row.exchangeRate,
    homeAmountMinor: row.homeAmountMinor,
    categoryId: only?.categoryId ?? null,
    categoryName: only?.categoryName ?? null,
    categoryColor: only?.categoryColor ?? null,
    splits,
    transfer:
      row.transferId === null
        ? null
        : {
            id: row.transferId,
            accountId: row.transferAccountId ?? '',
            accountName: row.transferAccountName ?? '',
            accountBank: row.transferAccountBank ?? '',
            postedAt: row.transferPostedAt ?? '',
            description: row.transferDescription ?? '',
            amountMinor: row.transferAmountMinor ?? 0,
            currency: row.transferCurrency ?? '',
          },
    suggestedTransfer: suggestedTransferLeg,
    rule,
    subscription,
    externalId: row.externalId,
    notes: row.notes,
    statementBalanceMinor: row.statementBalanceMinor,
    kind: row.kind === 'adjustment' ? 'adjustment' : 'normal',
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/** Matches a transaction's category postings, for whichever category is asked for. */
function categoryMatch(query: TransactionQuery): SQL | null {
  if (query.categoryId) return sql`share.category_id = ${query.categoryId}`;
  if (query.uncategorized) return sql`share.category_id is null`;
  return null;
}

/**
 * What a row contributes to the totals, in the home currency. null without an
 * exchange rate. See TransactionTotals.
 */
function countedAmount(query: TransactionQuery): SQL {
  const match = categoryMatch(query);
  if (match) {
    const share = sql`(
      select -coalesce(sum(share.amount_minor), 0) from postings share
      where share.transaction_id = ${postings.transactionId}
        and share.account_id is null and ${match}
    )`;
    return homeAmount(share, accounts.currency, postings.postedAt);
  }

  if (query.accountId) return lineHomeAmount;
  return sql`(case when ${other.id} is null then ${lineHomeAmount} else 0 end)`;
}

function buildWhere(query: TransactionQuery): SQL | undefined {
  const clauses: (SQL | undefined)[] = [];

  if (query.accountId) clauses.push(eq(postings.accountId, query.accountId));
  if (query.from) clauses.push(gte(postings.postedAt, query.from));
  if (query.to) clauses.push(lte(postings.postedAt, query.to));
  if (query.subscriptionId) {
    clauses.push(sql`exists (
      select 1 from subscription_links link
      where link.posting_id = ${postings.id} and link.state = 'linked'
        and link.subscription_id = ${query.subscriptionId}
    )`);
  }
  if (query.possibleTransfers) clauses.push(sql`${suggestedTransfer} is not null`);

  const match = categoryMatch(query);
  if (match) {
    clauses.push(sql`exists (
      select 1 from postings share
      where share.transaction_id = ${postings.transactionId}
        and share.account_id is null and ${match}
    )`);
  }

  const search = query.search?.trim();
  if (search) {
    // SQLite's LIKE is case-insensitive for ASCII, which is what a free-text
    // box should do. On Postgres this needs to become ILIKE.
    const pattern = `%${escapeLike(search)}%`;
    clauses.push(
      or(
        sql`${postings.description} LIKE ${pattern} ESCAPE '\\'`,
        sql`${postings.notes} LIKE ${pattern} ESCAPE '\\'`,
        sql`${accounts.name} LIKE ${pattern} ESCAPE '\\'`,
        sql`${accounts.bank} LIKE ${pattern} ESCAPE '\\'`,
      ),
    );
  }

  const present = clauses.filter((clause): clause is SQL => clause !== undefined);
  if (present.length === 0) return undefined;
  return and(...present);
}

function buildOrder(query: TransactionQuery): SQL[] {
  const direction = query.direction === 'asc' ? asc : desc;

  switch (query.sort) {
    case 'amountMinor':
      return [
        direction(sql`coalesce(${lineHomeAmount}, ${postings.amountMinor})`),
        desc(transactions.createdAt),
      ];
    case 'description':
      return [direction(postings.description), desc(postings.postedAt)];
    default:
      return [direction(postings.postedAt), desc(transactions.createdAt)];
  }
}

/** Keeps user-typed %, _ and \ from acting as LIKE wildcards. */
function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (match) => `\\${match}`);
}
