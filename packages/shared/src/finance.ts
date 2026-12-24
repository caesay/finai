/**
 * Core finance contracts.
 *
 * Money is always an integer count of minor units (cents) to keep arithmetic
 * exact. Negative amounts are money leaving the account.
 */

import type { AccountConnection } from './connections.js';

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

export interface Category {
  id: string;
  name: string;
  /** Hex colour used for the category chip. */
  color: string;
  createdAt: string;
  updatedAt: string;
}

export interface CategoryInput {
  name: string;
  color?: string;
}

/**
 * 'adjustment' rows are inserted by an import when a statement's balances and
 * amounts disagree — a missing or duplicated row upstream. They behave like any
 * other transaction but are called out in the UI.
 */
export type TransactionKind = 'normal' | 'adjustment';

export interface Transaction {
  id: string;
  accountId: string;
  /** Denormalized for display; the account is the source of truth. */
  accountName: string;
  accountBank: string;
  /** ISO-8601 date the transaction hit the account. */
  postedAt: string;
  description: string;
  amountMinor: number;
  currency: string;
  categoryId: string | null;
  categoryName: string | null;
  categoryColor: string | null;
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

/** Totals for the rows matching a transaction query, ignoring pagination. */
export interface TransactionTotals {
  inMinor: number;
  outMinor: number;
  netMinor: number;
}

export interface TransactionPage extends Page<Transaction> {
  totals: TransactionTotals;
}

/* ---------- audit ---------- */

export type AuditActor = 'user' | 'assistant' | 'system';

export type AuditEntity = 'transaction' | 'account' | 'category';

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
