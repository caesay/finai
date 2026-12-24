/**
 * Core finance contracts.
 *
 * Money is always an integer count of minor units (cents) to keep arithmetic
 * exact. Negative amounts are money leaving the account.
 */

import type { AccountConnection } from './connections.js';
import type { TransactionSubscription } from './subscriptions.js';

/** What everything is converted to, so that totals mean something. */
export const HOME_CURRENCY = 'GBP';

/** Converts an amount with the rate that came with it. null when there is no rate yet. */
export function toHome(amountMinor: number, exchangeRate: number | null): number | null {
  return exchangeRate === null ? null : Math.round(amountMinor * exchangeRate);
}

export type AccountType = 'checking' | 'savings' | 'credit' | 'investment' | 'cash';

export const ACCOUNT_TYPES: readonly AccountType[] = [
  'checking',
  'savings',
  'credit',
  'investment',
  'cash',
];

export interface Account {
  id: string;
  /** Institution the account is held at, e.g. "Monzo". */
  bank: string;
  /** User-facing label, e.g. "Joint current". */
  name: string;
  type: AccountType;
  /** ISO-4217 code. */
  currency: string;
  /** Balance before any recorded transaction. */
  openingBalanceMinor: number;
  /** openingBalanceMinor plus every transaction on the account. */
  balanceMinor: number;
  /** The balance in HOME_CURRENCY at the latest rate. null when there is no rate. */
  homeBalanceMinor: number | null;
  transactionCount: number;
  /** The remote account feeding this one, when it is fed by a connection. */
  connection: AccountConnection | null;
  createdAt: string;
  updatedAt: string;
}

export interface AccountInput {
  bank: string;
  name: string;
  type?: AccountType;
  currency?: string;
  openingBalanceMinor?: number;
}

/** Whether a category's transactions are spending or earnings. */
export type CategoryKind = 'expense' | 'income';

export interface Category {
  id: string;
  name: string;
  /** Hex colour used for the category chip. */
  color: string;
  kind: CategoryKind;
  createdAt: string;
  updatedAt: string;
}

export interface CategoryInput {
  name: string;
  color?: string;
  kind?: CategoryKind;
}

/**
 * 'adjustment' rows are inserted by an import when a statement's balances and
 * amounts disagree — a missing or duplicated row upstream. They behave like any
 * other transaction but are called out in the UI.
 */
export type TransactionKind = 'normal' | 'adjustment';

/** The share of a transaction that belongs to one category. */
export interface TransactionSplit {
  categoryId: string | null;
  categoryName: string | null;
  categoryColor: string | null;
  /** Signed like the transaction, so negative is money spent. */
  amountMinor: number;
}

export interface TransactionSplitInput {
  categoryId: string | null;
  amountMinor: number;
}

/** The other side of a transfer, or a row that could be one. */
export interface TransferLeg {
  id: string;
  accountId: string;
  accountName: string;
  accountBank: string;
  postedAt: string;
  description: string;
  /** Differs from the row's own when the money was exchanged on the way. */
  amountMinor: number;
  currency: string;
}

/**
 * One line of an account's statement.
 *
 * Underneath, this is a posting in a double-entry transaction. What balances it
 * is either one or more categories (`splits`) or another account (`transfer`),
 * never both.
 */
export interface Transaction {
  id: string;
  accountId: string;
  /** Denormalized for display; the account is the source of truth. */
  accountName: string;
  accountBank: string;
  /** ISO-8601 date the transaction hit the account. */
  postedAt: string;
  description: string;
  /** In the account's own currency, as the bank reported it. */
  amountMinor: number;
  currency: string;
  /** HOME_CURRENCY per unit of `currency` on the day. 1 for the home currency, null while unknown. */
  exchangeRate: number | null;
  /** The amount in HOME_CURRENCY at that rate. */
  homeAmountMinor: number | null;
  /** The category, when there is exactly one. null for a split or a transfer. */
  categoryId: string | null;
  categoryName: string | null;
  categoryColor: string | null;
  /** Adds up to the amount. Empty for a transfer. */
  splits: TransactionSplit[];
  transfer: TransferLeg | null;
  /** A row in another account that looks like the other half of a transfer. */
  suggestedTransfer: TransferLeg | null;
  /** The rule that chose the category, until something else changes it. */
  rule: { id: string; name: string } | null;
  /** The subscription this is a payment for. */
  subscription: TransactionSubscription | null;
  /** Identifier from the source system, used to skip duplicates on import. */
  externalId: string | null;
  notes: string | null;
  /**
   * Balance the statement reported after this transaction. Kept as imported —
   * the bank's own figure is more trustworthy than anything recomputed here.
   */
  statementBalanceMinor: number | null;
  kind: TransactionKind;
  createdAt: string;
  updatedAt: string;
}

export interface TransactionInput {
  accountId: string;
  postedAt: string;
  description: string;
  amountMinor: number;
  categoryId?: string | null;
  /** Divides the amount between categories. Takes precedence over categoryId. */
  splits?: TransactionSplitInput[];
  externalId?: string | null;
  notes?: string | null;
  statementBalanceMinor?: number | null;
  kind?: TransactionKind;
}

export type TransactionSortField = 'postedAt' | 'amountMinor' | 'description';

export interface TransactionQuery {
  page?: number;
  pageSize?: number;
  /** Matches description and notes. */
  search?: string;
  accountId?: string;
  categoryId?: string;
  /** When true, only transactions with no category. */
  uncategorized?: boolean;
  /** When true, only rows that look like half of a transfer. */
  possibleTransfers?: boolean;
  subscriptionId?: string;
  /** Inclusive ISO date bounds. */
  from?: string;
  to?: string;
  sort?: TransactionSortField;
  direction?: 'asc' | 'desc';
}

export interface Page<T> {
  items: T[];
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
}

/**
 * Totals for the rows matching a transaction query, ignoring pagination, in
 * HOME_CURRENCY.
 *
 * Transfers are left out unless the query is for one account, since moving money
 * between accounts is neither income nor spending. With a category filter, only
 * that category's share of a split counts.
 */
export interface TransactionTotals {
  inMinor: number;
  outMinor: number;
  netMinor: number;
  /** Rows left out because there is no exchange rate for their date yet. */
  unconvertedCount: number;
}

export interface TransactionPage extends Page<Transaction> {
  totals: TransactionTotals;
}

/* ---------- audit ---------- */

export type AuditActor = 'user' | 'assistant' | 'system';

export type AuditEntity =
  'transaction' | 'account' | 'category' | 'budget' | 'rule' | 'subscription';

export interface AuditChange {
  field: string;
  from: string | null;
  to: string | null;
}

export interface AuditEvent {
  id: string;
  at: string;
  actor: AuditActor;
  /** Connection id when a sync made the change. */
  actorId: string | null;
  actorName: string | null;
  entity: AuditEntity;
  entityId: string;
  action: 'create' | 'update' | 'delete';
  summary: string;
  changes: AuditChange[];
}

export interface AuditQuery {
  page?: number;
  pageSize?: number;
  /** Defaults to everything but user edits; the UI opts in to those. */
  actors?: AuditActor[];
  entity?: AuditEntity;
  entityId?: string;
}
