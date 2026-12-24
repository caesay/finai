import { index, integer, primaryKey, real, sqliteTable, text } from 'drizzle-orm/sqlite-core';

/**
 * SQLite schema. Kept dialect-specific on purpose — a Postgres move rewrites
 * this file and db/migrations.ts, while repositories and routes stay put
 * because they only speak Drizzle's query builder.
 *
 * Money columns are integer minor units. Timestamps are ISO-8601 strings so
 * values round-trip identically through SQLite and Postgres.
 */

export const accounts = sqliteTable('accounts', {
  id: text('id').primaryKey(),
  bank: text('bank').notNull(),
  name: text('name').notNull(),
  type: text('type').notNull().default('checking'),
  currency: text('currency').notNull().default('GBP'),
  openingBalanceMinor: integer('opening_balance_minor').notNull().default(0),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});

export const categories = sqliteTable('categories', {
  id: text('id').primaryKey(),
  name: text('name').notNull().unique(),
  color: text('color').notNull().default('#6b7280'),
  kind: text('kind').notNull().default('expense'),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});

/**
 * The ledger is double entry: a transaction is a set of postings that sum to
 * zero. Everything about what the bank said lives on the account's posting,
 * because the two halves of a transfer are described separately by two banks.
 */
export const transactions = sqliteTable('transactions', {
  id: text('id').primaryKey(),
  kind: text('kind').notNull().default('normal'),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});

/**
 * With a pattern, a rule categorizes transactions as they arrive; the newest
 * match wins. Without one its note is guidance for the assistant.
 */
export const rules = sqliteTable('rules', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  /** A regular expression tested against the description and the notes, ignoring case. */
  pattern: text('pattern'),
  note: text('note'),
  /** 'in', 'out', or null for either. */
  direction: text('direction'),
  accountId: text('account_id').references(() => accounts.id, { onDelete: 'cascade' }),
  /** Inclusive limits on the size of the amount, regardless of its sign. */
  minAmountMinor: integer('min_amount_minor'),
  maxAmountMinor: integer('max_amount_minor'),
  categoryId: text('category_id').references(() => categories.id, { onDelete: 'cascade' }),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});

/**
 * With `accountId` set, a posting is a line on that account's statement and the
 * bank columns are filled in. Without it, a posting is what the money was for:
 * a category, or nothing yet when both ids are null.
 *
 * A transaction holds either one account posting and one or more category
 * postings, or two account postings and nothing else, which is a transfer.
 */
export const postings = sqliteTable(
  'postings',
  {
    id: text('id').primaryKey(),
    transactionId: text('transaction_id')
      .notNull()
      .references(() => transactions.id, { onDelete: 'cascade' }),
    accountId: text('account_id').references(() => accounts.id),
    categoryId: text('category_id').references(() => categories.id, { onDelete: 'set null' }),
    amountMinor: integer('amount_minor').notNull(),
    postedAt: text('posted_at'),
    description: text('description'),
    notes: text('notes'),
    externalId: text('external_id'),
    /** Balance the statement reported after this row, when it carried one. */
    statementBalanceMinor: integer('statement_balance_minor'),
    /** On a category's posting: the rule that chose it. */
    ruleId: text('rule_id').references(() => rules.id, { onDelete: 'set null' }),
  },
  (table) => [
    index('postings_rule_idx').on(table.ruleId),
    index('postings_transaction_idx').on(table.transactionId),
    index('postings_account_idx').on(table.accountId, table.postedAt),
    index('postings_category_idx').on(table.categoryId),
    index('postings_amount_idx').on(table.amountMinor),
  ],
);

/** Pairs the user has said are not a transfer, smaller id first. */
export const dismissedTransfers = sqliteTable(
  'dismissed_transfers',
  {
    postingA: text('posting_a')
      .notNull()
      .references(() => postings.id, { onDelete: 'cascade' }),
    postingB: text('posting_b')
      .notNull()
      .references(() => postings.id, { onDelete: 'cascade' }),
  },
  (table) => [primaryKey({ columns: [table.postingA, table.postingB] })],
);

/** Account postings the assistant has not reviewed yet. */
export const reviewQueue = sqliteTable('review_queue', {
  postingId: text('posting_id')
    .primaryKey()
    .references(() => postings.id, { onDelete: 'cascade' }),
});

/** Each batch the assistant reviewed on its own, with the whole conversation. */
export const reviewRuns = sqliteTable(
  'review_runs',
  {
    id: text('id').primaryKey(),
    /** ReviewRunKind. */
    kind: text('kind').notNull().default('import'),
    startedAt: text('started_at').notNull(),
    finishedAt: text('finished_at'),
    status: text('status').notNull(),
    model: text('model').notNull(),
    transactionCount: integer('transaction_count').notNull(),
    from: text('from_date').notNull(),
    to: text('to_date').notNull(),
    unresolved: integer('unresolved').notNull().default(0),
    inputTokens: integer('input_tokens').notNull().default(0),
    cachedInputTokens: integer('cached_input_tokens').notNull().default(0),
    outputTokens: integer('output_tokens').notNull().default(0),
    error: text('error'),
    /** JSON array of ReviewEntry. */
    transcriptJson: text('transcript_json').notNull().default('[]'),
  },
  (table) => [index('review_runs_started_idx').on(table.startedAt)],
);

/**
 * What the assistant changed while reviewing an import, and how sure it was. `ruleId` and `categoryId` are
 * deliberately not foreign keys, because a decision outlives both.
 */
export const decisions = sqliteTable(
  'decisions',
  {
    id: text('id').primaryKey(),
    createdAt: text('created_at').notNull(),
    kind: text('kind').notNull(),
    /** 0 to 100. */
    confidence: integer('confidence').notNull(),
    summary: text('summary').notNull(),
    reason: text('reason').notNull(),
    status: text('status').notNull(),
    ruleId: text('rule_id'),
    categoryId: text('category_id'),
    /** RuleInput on either side of the decision, as JSON. */
    ruleBeforeJson: text('rule_before_json'),
    ruleAfterJson: text('rule_after_json'),
    resolvedAt: text('resolved_at'),
    resolvedBy: text('resolved_by'),
    /** What the user said was wrong, when the chat replaced this decision. */
    note: text('note'),
    reviewRunId: text('review_run_id').references(() => reviewRuns.id),
  },
  (table) => [
    index('decisions_run_idx').on(table.reviewRunId),
    index('decisions_status_idx').on(table.status, table.confidence),
    index('decisions_rule_idx').on(table.ruleId),
  ],
);

/** What a decision did to each transaction, which is what undoing it needs. */
export const decisionTransactions = sqliteTable(
  'decision_transactions',
  {
    decisionId: text('decision_id')
      .notNull()
      .references(() => decisions.id, { onDelete: 'cascade' }),
    postingId: text('posting_id')
      .notNull()
      .references(() => postings.id, { onDelete: 'cascade' }),
    /** JSON of CategoryState. */
    beforeJson: text('before_json').notNull(),
    afterCategoryId: text('after_category_id'),
    fromLabel: text('from_label'),
    toLabel: text('to_label'),
  },
  (table) => [
    primaryKey({ columns: [table.decisionId, table.postingId] }),
    index('decision_transactions_posting_idx').on(table.postingId),
  ],
);

/**
 * What a category's budget is from one month onwards, until the next row for
 * it. A null amount means it has no budget from then on.
 */
export const budgetAssignments = sqliteTable(
  'budget_assignments',
  {
    categoryId: text('category_id')
      .notNull()
      .references(() => categories.id, { onDelete: 'cascade' }),
    currency: text('currency').notNull(),
    /** YYYY-MM. */
    effectiveMonth: text('effective_month').notNull(),
    period: text('period').notNull(),
    amountMinor: integer('amount_minor'),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => [primaryKey({ columns: [table.categoryId, table.currency, table.effectiveMonth] })],
);

/** What one unit of a currency was worth in the home currency on a day. */
export const exchangeRates = sqliteTable(
  'exchange_rates',
  {
    currency: text('currency').notNull(),
    /** YYYY-MM-DD. */
    date: text('date').notNull(),
    rate: real('rate').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.currency, table.date] }),
    index('exchange_rates_date_idx').on(table.date),
  ],
);

/** See the Subscription contract. Limits are in the home currency. */
export const subscriptions = sqliteTable('subscriptions', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  status: text('status').notNull(),
  amountMinor: integer('amount_minor').notNull(),
  currency: text('currency').notNull(),
  cycleUnit: text('cycle_unit').notNull(),
  cycleCount: integer('cycle_count').notNull(),
  nextPaymentAt: text('next_payment_at'),
  pattern: text('pattern'),
  accountId: text('account_id').references(() => accounts.id, { onDelete: 'set null' }),
  minAmountMinor: integer('min_amount_minor'),
  maxAmountMinor: integer('max_amount_minor'),
  notes: text('notes'),
  reason: text('reason'),
  confidence: integer('confidence'),
  archivedAt: text('archived_at'),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});

/** Payments of a subscription, and rows the user has said are not. */
export const subscriptionLinks = sqliteTable(
  'subscription_links',
  {
    subscriptionId: text('subscription_id')
      .notNull()
      .references(() => subscriptions.id, { onDelete: 'cascade' }),
    postingId: text('posting_id')
      .notNull()
      .references(() => postings.id, { onDelete: 'cascade' }),
    /** 'linked' or 'excluded'. */
    state: text('state').notNull(),
    /** 'match' is worked out again whenever anything changes; the others stay. */
    source: text('source').notNull(),
  },
  (table) => [primaryKey({ columns: [table.subscriptionId, table.postingId] })],
);

/**
 * An aggregator holding credentials for one or more remote accounts.
 *
 * The API key is stored as given: this is a single-user homelab deployment with
 * no auth in front of the database, so encrypting it here would only move the
 * key that decrypts it into the same volume.
 */
export const connections = sqliteTable('connections', {
  id: text('id').primaryKey(),
  provider: text('provider').notNull(),
  name: text('name').notNull(),
  apiKey: text('api_key').notNull(),
  status: text('status').notNull().default('active'),
  /** JSON blob of ConnectionSettings. */
  settingsJson: text('settings_json').notNull().default('{}'),
  lastSyncedAt: text('last_synced_at'),
  lastError: text('last_error'),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});

/**
 * One remote account at a connection, and the local account it feeds.
 *
 * A null `accountId` means the remote account was reviewed and ignored, which
 * is different from never having been seen — the row is still here, so it can
 * be linked later without a fresh review.
 */
export const connectionAccounts = sqliteTable(
  'connection_accounts',
  {
    id: text('id').primaryKey(),
    connectionId: text('connection_id')
      .notNull()
      .references(() => connections.id, { onDelete: 'cascade' }),
    remoteId: text('remote_id').notNull(),
    remoteName: text('remote_name').notNull(),
    institutionName: text('institution_name').notNull(),
    institutionLogo: text('institution_logo'),
    /** The upstream open banking provider, e.g. "gocardless". */
    remoteProvider: text('remote_provider'),
    currency: text('currency'),
    /** Last status the provider reported for this bank link. */
    status: text('status').notNull().default('unknown'),
    accountId: text('account_id').references(() => accounts.id, { onDelete: 'set null' }),
    anchorBalance: integer('anchor_balance', { mode: 'boolean' }).notNull().default(false),
    lastSyncedAt: text('last_synced_at'),
    lastError: text('last_error'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => [
    index('connection_accounts_connection_idx').on(table.connectionId),
    index('connection_accounts_account_idx').on(table.accountId),
  ],
);

export const auditEvents = sqliteTable(
  'audit_events',
  {
    id: text('id').primaryKey(),
    at: text('at').notNull(),
    actor: text('actor').notNull(),
    actorId: text('actor_id'),
    actorName: text('actor_name'),
    entity: text('entity').notNull(),
    entityId: text('entity_id').notNull(),
    action: text('action').notNull(),
    summary: text('summary').notNull(),
    changesJson: text('changes_json').notNull().default('[]'),
  },
  (table) => [
    index('audit_at_idx').on(table.at),
    index('audit_actor_idx').on(table.actor),
    index('audit_entity_idx').on(table.entity, table.entityId),
  ],
);
