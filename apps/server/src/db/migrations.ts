/**
 * Migrations are plain SQL applied in order and recorded in `schema_migrations`.
 *
 * They live in code rather than in generated files so the Docker image needs no
 * extra assets and `npm start` is always enough to bring a database up to date.
 * Keep statements append-only: never edit a migration that has shipped.
 */
export interface Migration {
  name: string;
  statements: string[];
}

export const MIGRATIONS: Migration[] = [
  {
    name: '0001_initial',
    statements: [
      `CREATE TABLE IF NOT EXISTS accounts (
        id TEXT PRIMARY KEY NOT NULL,
        bank TEXT NOT NULL,
        name TEXT NOT NULL,
        type TEXT NOT NULL DEFAULT 'checking',
        currency TEXT NOT NULL DEFAULT 'GBP',
        opening_balance_minor INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS categories (
        id TEXT PRIMARY KEY NOT NULL,
        name TEXT NOT NULL UNIQUE,
        color TEXT NOT NULL DEFAULT '#6b7280',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS transactions (
        id TEXT PRIMARY KEY NOT NULL,
        account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        posted_at TEXT NOT NULL,
        description TEXT NOT NULL,
        amount_minor INTEGER NOT NULL,
        category_id TEXT REFERENCES categories(id) ON DELETE SET NULL,
        external_id TEXT,
        notes TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS transactions_account_idx ON transactions(account_id)`,
      `CREATE INDEX IF NOT EXISTS transactions_posted_idx ON transactions(posted_at)`,
      `CREATE INDEX IF NOT EXISTS transactions_category_idx ON transactions(category_id)`,
      `CREATE TABLE IF NOT EXISTS automations (
        id TEXT PRIMARY KEY NOT NULL,
        name TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        entity TEXT NOT NULL DEFAULT 'transaction',
        trigger TEXT NOT NULL DEFAULT 'transaction.created',
        kind TEXT NOT NULL,
        sort_order INTEGER NOT NULL DEFAULT 0,
        rule_json TEXT,
        ai_json TEXT,
        action_json TEXT NOT NULL,
        last_run_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS audit_events (
        id TEXT PRIMARY KEY NOT NULL,
        at TEXT NOT NULL,
        actor TEXT NOT NULL,
        actor_id TEXT,
        actor_name TEXT,
        entity TEXT NOT NULL,
        entity_id TEXT NOT NULL,
        action TEXT NOT NULL,
        summary TEXT NOT NULL,
        changes_json TEXT NOT NULL DEFAULT '[]'
      )`,
      `CREATE INDEX IF NOT EXISTS audit_at_idx ON audit_events(at)`,
      `CREATE INDEX IF NOT EXISTS audit_actor_idx ON audit_events(actor)`,
      `CREATE INDEX IF NOT EXISTS audit_entity_idx ON audit_events(entity, entity_id)`,
    ],
  },
  {
    name: '0002_statement_balance',
    statements: [
      // The balance a statement reports after a row is authoritative, so it is
      // kept rather than recomputed.
      `ALTER TABLE transactions ADD COLUMN statement_balance_minor INTEGER`,
      // 'adjustment' marks a row the import inserted to reconcile a statement
      // whose balances and amounts disagree.
      `ALTER TABLE transactions ADD COLUMN kind TEXT NOT NULL DEFAULT 'normal'`,
    ],
  },
  {
    name: '0003_connections',
    statements: [
      `CREATE TABLE IF NOT EXISTS connections (
        id TEXT PRIMARY KEY NOT NULL,
        provider TEXT NOT NULL,
        name TEXT NOT NULL,
        api_key TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active',
        settings_json TEXT NOT NULL DEFAULT '{}',
        last_synced_at TEXT,
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS connection_accounts (
        id TEXT PRIMARY KEY NOT NULL,
        connection_id TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
        remote_id TEXT NOT NULL,
        remote_name TEXT NOT NULL,
        institution_name TEXT NOT NULL,
        institution_logo TEXT,
        remote_provider TEXT,
        currency TEXT,
        status TEXT NOT NULL DEFAULT 'unknown',
        account_id TEXT REFERENCES accounts(id) ON DELETE SET NULL,
        anchor_balance INTEGER NOT NULL DEFAULT 0,
        last_synced_at TEXT,
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      // One row per remote account per connection: a re-listing updates the row
      // it already has rather than stacking duplicates.
      `CREATE UNIQUE INDEX IF NOT EXISTS connection_accounts_remote_idx
        ON connection_accounts(connection_id, remote_id)`,
      `CREATE INDEX IF NOT EXISTS connection_accounts_connection_idx
        ON connection_accounts(connection_id)`,
      `CREATE INDEX IF NOT EXISTS connection_accounts_account_idx
        ON connection_accounts(account_id)`,
    ],
  },
  {
    name: '0004_drop_automations',
    statements: [`DROP TABLE IF EXISTS automations`],
  },
  {
    name: '0005_double_entry',
    statements: [
      // A transaction used to be one row: an account, an amount and a category.
      // It becomes a set of postings that sum to zero, so that a transfer is one
      // transaction between two accounts rather than an expense plus some income.
      `ALTER TABLE transactions RENAME TO transactions_single_entry`,
      `CREATE TABLE transactions (
        id TEXT PRIMARY KEY NOT NULL,
        kind TEXT NOT NULL DEFAULT 'normal',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      // account_id has no ON DELETE action on purpose: letting the database
      // remove one leg would leave the rest of the transaction unbalanced, so
      // the account repository settles those before the account goes.
      `CREATE TABLE postings (
        id TEXT PRIMARY KEY NOT NULL,
        transaction_id TEXT NOT NULL REFERENCES transactions(id) ON DELETE CASCADE,
        account_id TEXT REFERENCES accounts(id),
        category_id TEXT REFERENCES categories(id) ON DELETE SET NULL,
        amount_minor INTEGER NOT NULL,
        posted_at TEXT,
        description TEXT,
        notes TEXT,
        external_id TEXT,
        statement_balance_minor INTEGER,
        CHECK (account_id IS NULL OR category_id IS NULL),
        CHECK (account_id IS NULL OR (posted_at IS NOT NULL AND description IS NOT NULL))
      )`,
      `INSERT INTO transactions (id, kind, created_at, updated_at)
        SELECT id, kind, created_at, updated_at FROM transactions_single_entry`,
      `INSERT INTO postings (id, transaction_id, account_id, amount_minor, posted_at,
          description, notes, external_id, statement_balance_minor)
        SELECT id, id, account_id, amount_minor, posted_at,
          description, notes, external_id, statement_balance_minor
        FROM transactions_single_entry`,
      `INSERT INTO postings (id, transaction_id, category_id, amount_minor)
        SELECT lower(hex(randomblob(16))), id, category_id, -amount_minor
        FROM transactions_single_entry`,
      `DROP TABLE transactions_single_entry`,
      `CREATE INDEX postings_transaction_idx ON postings(transaction_id)`,
      `CREATE INDEX postings_account_idx ON postings(account_id, posted_at)`,
      `CREATE INDEX postings_category_idx ON postings(category_id)`,
      // Looking for the other half of a transfer is a search by amount.
      `CREATE INDEX postings_amount_idx ON postings(amount_minor)`,
      // Pairs the user has said are not a transfer, smaller id first.
      `CREATE TABLE dismissed_transfers (
        posting_a TEXT NOT NULL REFERENCES postings(id) ON DELETE CASCADE,
        posting_b TEXT NOT NULL REFERENCES postings(id) ON DELETE CASCADE,
        PRIMARY KEY (posting_a, posting_b)
      )`,
    ],
  },
  {
    name: '0006_budgets',
    statements: [
      `ALTER TABLE categories ADD COLUMN kind TEXT NOT NULL DEFAULT 'expense'`,
      `UPDATE categories SET kind = 'income' WHERE name = 'Income'`,
      // Each row says what a category's budget is from one month onwards, until
      // the next row. A null amount means it has no budget from then on.
      `CREATE TABLE budget_assignments (
        category_id TEXT NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
        currency TEXT NOT NULL,
        effective_month TEXT NOT NULL,
        period TEXT NOT NULL,
        amount_minor INTEGER,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (category_id, currency, effective_month)
      )`,
    ],
  },
  {
    name: '0007_review',
    statements: [
      // Written by the assistant. With a pattern, a rule is applied to
      // transactions as they arrive; without one its note is guidance.
      `CREATE TABLE rules (
        id TEXT PRIMARY KEY NOT NULL,
        name TEXT NOT NULL,
        pattern TEXT,
        note TEXT,
        direction TEXT,
        account_id TEXT REFERENCES accounts(id) ON DELETE CASCADE,
        category_id TEXT REFERENCES categories(id) ON DELETE CASCADE,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        CHECK ((pattern IS NULL) = (category_id IS NULL)),
        CHECK (pattern IS NOT NULL OR note IS NOT NULL)
      )`,
      // On a category's posting: the rule that put it there. Replacing the
      // category replaces the posting, so this never outlives the choice.
      `ALTER TABLE postings ADD COLUMN rule_id TEXT REFERENCES rules(id) ON DELETE SET NULL`,
      `CREATE INDEX postings_rule_idx ON postings(rule_id)`,
      // Account postings the assistant has not looked at yet.
      `CREATE TABLE review_queue (
        posting_id TEXT PRIMARY KEY NOT NULL REFERENCES postings(id) ON DELETE CASCADE
      )`,
      // What the assistant did while reviewing an import. rule_id and category_id
      // are not foreign keys: a decision outlives both.
      `CREATE TABLE decisions (
        id TEXT PRIMARY KEY NOT NULL,
        created_at TEXT NOT NULL,
        kind TEXT NOT NULL,
        confidence INTEGER NOT NULL,
        summary TEXT NOT NULL,
        reason TEXT NOT NULL,
        status TEXT NOT NULL,
        rule_id TEXT,
        category_id TEXT,
        rule_before_json TEXT,
        rule_after_json TEXT,
        resolved_at TEXT,
        resolved_by TEXT,
        note TEXT
      )`,
      `CREATE INDEX decisions_status_idx ON decisions(status, confidence)`,
      `CREATE INDEX decisions_rule_idx ON decisions(rule_id)`,
      // What each decision did to each transaction, which is what undoing needs.
      `CREATE TABLE decision_transactions (
        decision_id TEXT NOT NULL REFERENCES decisions(id) ON DELETE CASCADE,
        posting_id TEXT NOT NULL REFERENCES postings(id) ON DELETE CASCADE,
        before_json TEXT NOT NULL,
        after_category_id TEXT,
        from_label TEXT,
        to_label TEXT,
        PRIMARY KEY (decision_id, posting_id)
      )`,
      `CREATE INDEX decision_transactions_posting_idx ON decision_transactions(posting_id)`,
    ],
  },
  {
    name: '0008_review_runs',
    statements: [
      // One row per batch, with the whole conversation.
      `CREATE TABLE review_runs (
        id TEXT PRIMARY KEY NOT NULL,
        started_at TEXT NOT NULL,
        finished_at TEXT,
        status TEXT NOT NULL,
        model TEXT NOT NULL,
        transaction_count INTEGER NOT NULL,
        from_date TEXT NOT NULL,
        to_date TEXT NOT NULL,
        unresolved INTEGER NOT NULL DEFAULT 0,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        cached_input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        error TEXT,
        transcript_json TEXT NOT NULL DEFAULT '[]'
      )`,
      `CREATE INDEX review_runs_started_idx ON review_runs(started_at)`,
      `ALTER TABLE decisions ADD COLUMN review_run_id TEXT REFERENCES review_runs(id)`,
      `CREATE INDEX decisions_run_idx ON decisions(review_run_id)`,
    ],
  },
  {
    name: '0009_rule_amounts',
    statements: [
      // Limits on the size of the amount, inclusive and regardless of its sign.
      `ALTER TABLE rules ADD COLUMN min_amount_minor INTEGER`,
      `ALTER TABLE rules ADD COLUMN max_amount_minor INTEGER`,
    ],
  },
  {
    name: '0010_rates_and_subscriptions',
    statements: [
      // What one unit of a currency was worth in the home currency on a day. A
      // day is fetched whole, so having any row for it means it is complete.
      `CREATE TABLE exchange_rates (
        currency TEXT NOT NULL,
        date TEXT NOT NULL,
        rate REAL NOT NULL,
        PRIMARY KEY (currency, date)
      ) WITHOUT ROWID`,
      `CREATE INDEX exchange_rates_date_idx ON exchange_rates(date)`,
      `CREATE TABLE subscriptions (
        id TEXT PRIMARY KEY NOT NULL,
        name TEXT NOT NULL,
        status TEXT NOT NULL,
        amount_minor INTEGER NOT NULL,
        currency TEXT NOT NULL,
        cycle_unit TEXT NOT NULL,
        cycle_count INTEGER NOT NULL,
        next_payment_at TEXT,
        pattern TEXT,
        account_id TEXT REFERENCES accounts(id) ON DELETE SET NULL,
        min_amount_minor INTEGER,
        max_amount_minor INTEGER,
        notes TEXT,
        reason TEXT,
        confidence INTEGER,
        archived_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      // 'linked' is a payment. 'excluded' is one the user took off, which the
      // matcher must not put back.
      `CREATE TABLE subscription_links (
        subscription_id TEXT NOT NULL REFERENCES subscriptions(id) ON DELETE CASCADE,
        posting_id TEXT NOT NULL REFERENCES postings(id) ON DELETE CASCADE,
        state TEXT NOT NULL,
        source TEXT NOT NULL,
        PRIMARY KEY (subscription_id, posting_id)
      )`,
      // A payment is for one subscription.
      `CREATE UNIQUE INDEX subscription_links_payment_idx
        ON subscription_links(posting_id) WHERE state = 'linked'`,
      `ALTER TABLE review_runs ADD COLUMN kind TEXT NOT NULL DEFAULT 'import'`,
    ],
  },
];
