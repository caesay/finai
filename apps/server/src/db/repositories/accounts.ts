import { randomUUID } from 'node:crypto';

import {
  type Account,
  type AccountConnection,
  type AccountInput,
  type AccountType,
  toHome,
} from '@finai/shared';
import { and, asc, eq, getTableColumns, inArray, isNotNull, ne, sql } from 'drizzle-orm';

import type { Db } from '../client.js';
import { accounts, postings, transactions } from '../schema.js';
import { ConnectionRepository } from './connections.js';
import { latestRate } from './exchange-rates.js';
import { LedgerError, releaseLegs } from './transactions.js';

/**
 * Account balances are derived: opening balance plus every posting. Storing
 * a running balance would drift the moment a transaction is edited or deleted.
 */
export class AccountRepository {
  private readonly links: ConnectionRepository;

  constructor(private readonly db: Db) {
    this.links = new ConnectionRepository(db);
  }

  async list(): Promise<Account[]> {
    // The connection lookup is a separate query on purpose: joining it in would
    // multiply the transaction rows an account is aggregated over.
    const [rows, connectionsByAccount] = await Promise.all([
      this.db
        .select({
          ...getTableColumns(accounts),
          movementMinor: sql<number>`coalesce(sum(${postings.amountMinor}), 0)`,
          rate: latestRate(accounts.currency),
          transactionCount: sql<number>`count(${postings.id})`,
        })
        .from(accounts)
        .leftJoin(postings, eq(postings.accountId, accounts.id))
        .groupBy(accounts.id)
        .orderBy(asc(accounts.bank), asc(accounts.name)),
      this.links.statusByAccount() as Promise<Map<string, AccountConnection>>,
    ]);

    return rows.map((row) => ({
      homeBalanceMinor: toHome(row.openingBalanceMinor + Number(row.movementMinor), row.rate),
      id: row.id,
      bank: row.bank,
      name: row.name,
      type: row.type as AccountType,
      currency: row.currency,
      openingBalanceMinor: row.openingBalanceMinor,
      balanceMinor: row.openingBalanceMinor + Number(row.movementMinor),
      transactionCount: Number(row.transactionCount),
      connection: connectionsByAccount.get(row.id) ?? null,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    }));
  }

  async get(id: string): Promise<Account | null> {
    const all = await this.list();
    return all.find((account) => account.id === id) ?? null;
  }

  async create(input: AccountInput): Promise<Account> {
    const now = new Date().toISOString();
    const id = randomUUID();

    await this.db.insert(accounts).values({
      id,
      bank: input.bank,
      name: input.name,
      type: input.type ?? 'checking',
      currency: input.currency ?? 'GBP',
      openingBalanceMinor: input.openingBalanceMinor ?? 0,
      createdAt: now,
      updatedAt: now,
    });

    const created = await this.get(id);
    if (!created) throw new Error('Account disappeared immediately after creation');
    return created;
  }

  async update(id: string, input: Partial<AccountInput>): Promise<Account | null> {
    const existing = await this.get(id);
    if (!existing) return null;
    if (input.currency !== undefined && input.currency !== existing.currency) {
      // Its amounts balance against other accounts in the currency they were in.
      if (this.transfersOf(id).all().length > 0) {
        throw new LedgerError(
          'This account has transfers, so its currency cannot change. Unpair them first.',
        );
      }
    }

    await this.db
      .update(accounts)
      .set({
        bank: input.bank ?? existing.bank,
        name: input.name ?? existing.name,
        type: input.type ?? existing.type,
        currency: input.currency ?? existing.currency,
        openingBalanceMinor: input.openingBalanceMinor ?? existing.openingBalanceMinor,
        updatedAt: new Date().toISOString(),
      })
      .where(eq(accounts.id, id));

    return this.get(id);
  }

  /**
   * Takes the account's transactions with it. The other half of a transfer
   * belongs to an account that is staying, so it is kept, uncategorized.
   */
  async delete(id: string): Promise<boolean> {
    const existing = await this.get(id);
    if (!existing) return false;

    this.db.transaction((tx) => {
      const inThisAccount = tx
        .select({ id: postings.transactionId })
        .from(postings)
        .where(eq(postings.accountId, id));
      const transfers = this.transfersOf(id);

      releaseLegs(tx, and(eq(postings.accountId, id), inArray(postings.transactionId, transfers)));
      tx.delete(transactions).where(inArray(transactions.id, inThisAccount)).run();
      tx.delete(accounts).where(eq(accounts.id, id)).run();
    });

    return true;
  }

  /** Transactions between this account and another. */
  private transfersOf(id: string) {
    const inThisAccount = this.db
      .select({ id: postings.transactionId })
      .from(postings)
      .where(eq(postings.accountId, id));
    return this.db
      .select({ id: postings.transactionId })
      .from(postings)
      .where(
        and(
          isNotNull(postings.accountId),
          ne(postings.accountId, id),
          inArray(postings.transactionId, inThisAccount),
        ),
      );
  }
}
