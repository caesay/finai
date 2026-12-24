import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { Account, BudgetAmount, BudgetMonth, Category, Transaction } from '@finai/shared';
import { asSchema, type ToolSet } from 'ai';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, expect, test } from 'vitest';

import { buildApp } from '../app.js';
import { loadConfig } from '../config.js';
import { createTools } from './tools.js';

let app: FastifyInstance;
let tools: ToolSet;
let dataDir: string;
let account: Account;

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'finai-tools-'));
  app = await buildApp(
    loadConfig({
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      DATA_DIR: dataDir,
      DATABASE_URL: ':memory:',
      CONNECTION_SYNC_INTERVAL_MINUTES: '0',
    }),
  );

  account = await app.repositories.accounts.create({ bank: 'Revolut', name: 'Personal GBP' });

  tools = createTools(app.repositories, { source: 'chat' });
});

afterEach(async () => {
  await app.close();
  await rm(dataDir, { recursive: true, force: true });
});

/** Checks the arguments and runs the tool, as the AI SDK does for the model. */
async function call<T>(name: string, args: Record<string, unknown> = {}): Promise<T> {
  const tool = tools[name];
  if (!tool?.execute) throw new Error(`There is no tool called ${name}`);

  const input = await asSchema(tool.inputSchema).validate?.(args);
  if (!input?.success) throw new Error(`Invalid arguments for ${name}`);

  const result: unknown = await tool.execute(input.value, {
    toolCallId: 'test',
    messages: [],
    context: undefined,
  });
  return JSON.parse(result as string) as T;
}

async function categoryNamed(name: string): Promise<Category> {
  const category = (await app.repositories.categories.list()).find((item) => item.name === name);
  if (!category) throw new Error(`Seed category "${name}" is missing`);
  return category;
}

async function addTransaction(description: string): Promise<Transaction> {
  return app.repositories.transactions.create({
    accountId: account.id,
    postedAt: '2026-08-07',
    description,
    amountMinor: -42_019,
  });
}

const REVIEW_TOOLS = [
  'categorize_transactions',
  'create_category',
  'create_rule',
  'delete_rule',
  'find_transfer_candidates',
  'keep_separate',
  'link_subscription_payments',
  'list_categories',
  'list_rules',
  'list_subscriptions',
  'list_transactions',
  'pair_transfers',
  'preview_rule',
  'preview_subscription',
  'suggest_subscription',
  'update_rule',
  'update_subscription',
];

const CHAT_TOOLS = [
  ...REVIEW_TOOLS.filter((name) => name !== 'suggest_subscription'),
  'add_guidance',
  'add_subscription',
  'apply_rule',
  'delete_budgets',
  'delete_category',
  'delete_subscription',
  'get_budgets',
  'get_decision',
  'list_accounts',
  'list_audit_events',
  'list_connections',
  'list_decisions',
  'resolve_decisions',
  'set_budgets',
  'set_subscription_status',
  'split_transaction',
  'undo_decisions',
  'unlink_subscription_payments',
  'unpair_transfer',
  'update_category',
].sort();

test('the assistant is offered finance tools and nothing else', () => {
  const review = createTools(app.repositories, { source: 'review', runId: '', batch: new Set() });

  expect(Object.keys(review).sort()).toEqual(REVIEW_TOOLS);
  expect(Object.keys(tools).sort()).toEqual(CHAT_TOOLS);
});

test('only a review is asked how sure it is', async () => {
  const schemaOf = async (set: ToolSet) =>
    JSON.stringify(await asSchema(set['create_rule']?.inputSchema).jsonSchema);

  expect(await schemaOf(tools)).not.toContain('confidence');
  expect(
    await schemaOf(
      createTools(app.repositories, { source: 'review', runId: '', batch: new Set() }),
    ),
  ).toContain('confidence');
});

test('it can read accounts and transactions', async () => {
  await addTransaction('Westjet8382110948252');

  const accounts = await call<Account[]>('list_accounts');
  expect(accounts[0]?.name).toBe('Personal GBP');

  const page = await call<{ items: Transaction[]; total: number }>('list_transactions', {
    uncategorized: true,
  });
  expect(page.total).toBe(1);
  expect(page.items[0]?.description).toBe('Westjet8382110948252');
});

test('it can categorize a single transaction, and the change is attributed to it', async () => {
  const transaction = await addTransaction('Westjet8382110948252');
  const travel = await categoryNamed('Travel');

  await call('categorize_transactions', {
    items: [{ transactionId: transaction.id, categoryId: travel.id, reason: 'It is an airline.' }],
  });

  const updated = await app.repositories.transactions.get(transaction.id);
  expect(updated?.categoryName).toBe('Travel');

  const events = await app.repositories.audit.list({ actors: ['assistant'] });
  expect(events.items[0]?.summary).toContain('as Travel');
});

test('a bad id is explained to the model', async () => {
  await expect(
    call('categorize_transactions', {
      items: [
        {
          transactionId: '00000000-0000-4000-8000-000000000000',
          categoryId: (await categoryNamed('Travel')).id,
          reason: 'A guess.',
        },
      ],
    }),
  ).rejects.toThrow('No transaction');
});

test('there is no tool for deleting a transaction or an account', () => {
  const names = Object.keys(tools);

  // Transactions and accounts are records of what a bank did; the assistant
  // gets to have opinions about them, not to rewrite them.
  expect(names.some((name) => name.includes('delete_transaction'))).toBe(false);
  expect(names.some((name) => name.includes('delete_account'))).toBe(false);
  expect(names.some((name) => name.includes('create_transaction'))).toBe(false);
});

/* ---------- budgets ---------- */

interface BudgetResult {
  changed: number;
  failed?: { id: string; error: string }[];
  budgets: { current: BudgetAmount | null; next: { month: string } | null }[];
}

const budgetIn = async (month: string, name: string): Promise<BudgetAmount | null> => {
  const { settings } = await call<BudgetMonth>('get_budgets', { month });
  return settings.find((setting) => setting.categoryName === name)?.current ?? null;
};

test('it can create, change and delete budgets, and each is attributed to it', async () => {
  const groceries = (await categoryNamed('Groceries')).id;
  const travel = (await categoryNamed('Travel')).id;

  const created = await call<BudgetResult>('set_budgets', {
    month: '2026-08',
    scope: 'year',
    budgets: [
      { categoryId: groceries, period: 'monthly', amountMinor: 40_000 },
      { categoryId: travel, period: 'annual', amountMinor: 150_000 },
    ],
  });
  expect(created.changed).toBe(2);
  expect(await budgetIn('2026-01', 'Groceries')).toEqual({
    period: 'monthly',
    amountMinor: 40_000,
  });
  expect(await budgetIn('2026-08', 'Travel')).toEqual({ period: 'annual', amountMinor: 150_000 });

  await call('set_budgets', {
    month: '2026-08',
    scope: 'month',
    budgets: [{ categoryId: groceries, period: 'monthly', amountMinor: 50_000 }],
  });
  expect((await budgetIn('2026-07', 'Groceries'))?.amountMinor).toBe(40_000);
  expect((await budgetIn('2026-08', 'Groceries'))?.amountMinor).toBe(50_000);

  const deleted = await call<BudgetResult>('delete_budgets', {
    month: '2026-08',
    scope: 'year',
    categoryIds: [groceries],
  });
  expect(deleted.budgets[0]).toMatchObject({ current: null, next: null });
  expect(await budgetIn('2026-01', 'Groceries')).toBeNull();
  expect(await budgetIn('2026-08', 'Travel')).not.toBeNull();

  const events = await app.repositories.audit.list({ actors: ['assistant'], entity: 'budget' });
  expect(events.items.map((event) => event.action)).toEqual([
    'delete',
    'update',
    'update',
    'update',
  ]);
});

test('a budget that would make no sense is refused, without losing the others', async () => {
  const timing = { month: '2026-08', scope: 'year' };
  const income = { categoryId: (await categoryNamed('Income')).id, period: 'monthly' };
  const health = { categoryId: (await categoryNamed('Health')).id, period: 'monthly' };

  const result = await call<BudgetResult>('set_budgets', {
    ...timing,
    budgets: [
      { ...income, amountMinor: 100 },
      { ...health, amountMinor: 5_000 },
    ],
  });
  expect(result.changed).toBe(1);
  expect(result.failed?.[0]).toMatchObject({ id: income.categoryId });
  expect((await budgetIn('2026-08', 'Health'))?.amountMinor).toBe(5_000);
});
