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
];
