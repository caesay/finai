import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type {
  Account,
  BudgetAssignmentInput,
  BudgetLine,
  BudgetMonth,
  Category,
  Transaction,
  TransactionInput,
  TransactionPage,
  TransferLeg,
} from '@finai/shared';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, expect, test } from 'vitest';

import { buildApp } from '../app.js';
import { loadConfig } from '../config.js';

let app: FastifyInstance;
let dataDir: string;
let checking: Account;
let savings: Account;
let groceries: Category;
let transport: Category;
let income: Category;

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'finai-ledger-'));
  app = await buildApp(
    loadConfig({
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      DATA_DIR: dataDir,
      DATABASE_URL: ':memory:',
      CONNECTION_SYNC_INTERVAL_MINUTES: '0',
    }),
  );

  checking = await app.repositories.accounts.create({ bank: 'Monzo', name: 'Current' });
  savings = await app.repositories.accounts.create({ bank: 'Marcus', name: 'Savings' });

  const categories = await app.repositories.categories.list();
  const named = (name: string) => categories.find((item) => item.name === name) as Category;
  groceries = named('Groceries');
  transport = named('Transport');
  income = named('Income');
});

afterEach(async () => {
  await app.close();
  await rm(dataDir, { recursive: true, force: true });
});

function add(input: Partial<TransactionInput> & { amountMinor: number }): Promise<Transaction> {
  return app.repositories.transactions.create({
    accountId: checking.id,
    postedAt: '2026-01-15',
    description: 'Something',
    ...input,
  });
}

async function request<T>(
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  url: string,
  payload?: object,
): Promise<{ status: number; body: T }> {
  const response = await app.inject({
    method,
    url: `/api${url}`,
    ...(payload ? { payload } : {}),
  });
  return {
    status: response.statusCode,
    body: (response.body === '' ? undefined : response.json()) as T,
  };
}

async function list(query = ''): Promise<TransactionPage> {
  return (await request<TransactionPage>('GET', `/transactions${query}`)).body;
}

async function balances(): Promise<Record<string, number>> {
  const accounts = await app.repositories.accounts.list();
  return Object.fromEntries(accounts.map((account) => [account.name, account.balanceMinor]));
}

async function budget(
  category: Category,
  input: Partial<BudgetAssignmentInput> & Pick<BudgetAssignmentInput, 'amount'>,
): Promise<void> {
  const { status } = await request('PUT', `/budgets/${category.id}`, {
    month: '2026-01',
    scope: 'year',
    ...input,
  });
  expect(status).toBe(200);
}

async function view(month: string): Promise<BudgetMonth> {
  return (await request<BudgetMonth>('GET', `/budgets?month=${month}`)).body;
}

async function line(category: Category, month: string): Promise<BudgetLine | undefined> {
  return (await view(month)).lines.find((item) => item.categoryId === category.id);
}

/* ---------- transfers ---------- */

test('the two halves of a transfer are suggested, and nothing changes until confirmed', async () => {
  const out = await add({ amountMinor: -50_000, postedAt: '2026-01-10' });
  const into = await add({
    accountId: savings.id,
    amountMinor: 50_000,
    postedAt: '2026-01-12',
  });
  await add({ amountMinor: -900 });

  const suggested = await list('?possibleTransfers=true');
  expect(suggested.items.map((item) => item.suggestedTransfer?.id).sort()).toEqual(
    [out.id, into.id].sort(),
  );
  expect(suggested.items.every((item) => item.transfer === null)).toBe(true);
  expect((await view('2026-01')).spentMinor).toBe(50_900);
});

test('a confirmed transfer is neither income nor spending, and balances do not move', async () => {
  const out = await add({ amountMinor: -50_000 });
  const into = await add({ accountId: savings.id, amountMinor: 50_000 });
  await add({ amountMinor: -900 });
  const before = await balances();

  const paired = await request<Transaction>('POST', `/transactions/${out.id}/transfer`, {
    otherId: into.id,
  });
  expect(paired.body.transfer?.id).toBe(into.id);
  expect(paired.body.splits).toEqual([]);
  expect((await app.repositories.transactions.get(into.id))?.transfer?.id).toBe(out.id);

  expect(await balances()).toEqual(before);
  const month = await view('2026-01');
  expect(month.spentMinor).toBe(900);
  expect(month.incomeToDateMinor).toBe(0);

  // Both statements still show their own line.
  const all = await list();
  expect(all.total).toBe(3);
  expect(all.totals).toEqual({
    inMinor: 0,
    outMinor: -900,
    netMinor: -900,
    unconvertedCount: 0,
  });
  expect((await list(`?accountId=${savings.id}`)).totals.inMinor).toBe(50_000);
  expect((await list('?uncategorized=true')).total).toBe(1);
  expect((await list('?possibleTransfers=true')).total).toBe(0);
});

test('unpairing puts both lines back, uncategorized', async () => {
  const out = await add({ amountMinor: -50_000 });
  const into = await add({ accountId: savings.id, amountMinor: 50_000 });
  const before = await balances();

  await request('POST', `/transactions/${out.id}/transfer`, { otherId: into.id });
  await request('DELETE', `/transactions/${into.id}/transfer`);

  expect(await balances()).toEqual(before);
  const page = await list('?uncategorized=true');
  expect(page.items.map((item) => item.amountMinor).sort()).toEqual([-50_000, 50_000]);
  expect(page.items.every((item) => item.transfer === null)).toBe(true);
});

test('a dismissed pair is not suggested again but can still be paired by hand', async () => {
  const out = await add({ amountMinor: -50_000 });
  const into = await add({ accountId: savings.id, amountMinor: 50_000 });

  const dismissed = await request('POST', `/transactions/${into.id}/transfer/dismiss`, {
    otherId: out.id,
  });
  expect(dismissed.status).toBe(204);
  expect((await list('?possibleTransfers=true')).total).toBe(0);

  const candidates = await request<TransferLeg[]>(
    'GET',
    `/transactions/${out.id}/transfer-candidates`,
  );
  expect(candidates.body.map((leg) => leg.id)).toEqual([into.id]);
});

test('only opposite amounts in two accounts can be a transfer', async () => {
  const euros = await app.repositories.accounts.create({
    bank: 'N26',
    name: 'Euro',
    currency: 'EUR',
  });
  const out = await add({ amountMinor: -500 });
  const sameAccount = await add({ amountMinor: 500 });
  const wrongAmount = await add({ accountId: savings.id, amountMinor: 499 });
  const wrongDirection = await add({ accountId: euros.id, amountMinor: -500 });

  expect((await list('?possibleTransfers=true')).total).toBe(0);
  for (const candidate of [sameAccount, wrongAmount, wrongDirection]) {
    const { status } = await request('POST', `/transactions/${out.id}/transfer`, {
      otherId: candidate.id,
    });
    expect(status).toBe(400);
  }
});

test('a transfer cannot be given a category or a new amount', async () => {
  const out = await add({ amountMinor: -500 });
  const into = await add({ accountId: savings.id, amountMinor: 500 });
  await request('POST', `/transactions/${out.id}/transfer`, { otherId: into.id });

  for (const change of [{ categoryId: groceries.id }, { amountMinor: -400 }]) {
    expect((await request('PATCH', `/transactions/${out.id}`, change)).status).toBe(400);
  }
  expect((await balances()).Current).toBe(-500);

  const renamed = await request<Transaction>('PATCH', `/transactions/${out.id}`, {
    description: 'To savings',
  });
  expect(renamed.body.description).toBe('To savings');
});

test('deleting an account keeps the other half of its transfers', async () => {
  const out = await add({ amountMinor: -500 });
  const into = await add({ accountId: savings.id, amountMinor: 500 });
  await add({ accountId: savings.id, amountMinor: 20 });
  await request('POST', `/transactions/${out.id}/transfer`, { otherId: into.id });

  await request('DELETE', `/accounts/${savings.id}`);

  expect(await balances()).toEqual({ Current: -500 });
  const page = await list();
  expect(page.total).toBe(1);
  expect(page.items[0]).toMatchObject({ id: out.id, transfer: null, categoryId: null });
  expect(page.items[0]?.splits).toHaveLength(1);
});

test('deleting one half of a transfer leaves the other to be categorized', async () => {
  const out = await add({ amountMinor: -500 });
  const into = await add({ accountId: savings.id, amountMinor: 500 });
  await request('POST', `/transactions/${out.id}/transfer`, { otherId: into.id });
  await request('DELETE', `/transactions/${into.id}`);

  expect(await balances()).toEqual({ Current: -500, Savings: 0 });
  expect((await list('?uncategorized=true')).total).toBe(1);
});

/* ---------- splits ---------- */

test('a split counts towards each of its categories', async () => {
  const shop = await add({ amountMinor: -6_000 });
  const split = await request<Transaction>('PATCH', `/transactions/${shop.id}`, {
    splits: [
      { categoryId: groceries.id, amountMinor: -4_500 },
      { categoryId: transport.id, amountMinor: -1_500 },
    ],
  });

  expect(split.body.categoryId).toBeNull();
  expect(split.body.splits.map((item) => item.categoryName)).toEqual(['Groceries', 'Transport']);

  const filtered = await list(`?categoryId=${transport.id}`);
  expect(filtered.total).toBe(1);
  expect(filtered.totals.outMinor).toBe(-1_500);
  expect((await balances()).Current).toBe(-6_000);
});

test('a split that does not add up is refused and changes nothing', async () => {
  const shop = await add({ amountMinor: -6_000, categoryId: groceries.id });

  const bad = await request('PATCH', `/transactions/${shop.id}`, {
    splits: [{ categoryId: transport.id, amountMinor: -1_500 }],
  });
  expect(bad.status).toBe(400);
  expect((await app.repositories.transactions.get(shop.id))?.categoryId).toBe(groceries.id);
});

test('changing an amount carries its only category along, but not a split', async () => {
  const shop = await add({ amountMinor: -6_000, categoryId: groceries.id });
  await request('PATCH', `/transactions/${shop.id}`, { amountMinor: -7_000 });
  expect((await list(`?categoryId=${groceries.id}`)).totals.outMinor).toBe(-7_000);

  await request('PATCH', `/transactions/${shop.id}`, {
    splits: [
      { categoryId: groceries.id, amountMinor: -6_000 },
      { categoryId: null, amountMinor: -1_000 },
    ],
  });
  const { status } = await request('PATCH', `/transactions/${shop.id}`, { amountMinor: -1 });
  expect(status).toBe(400);
});

/* ---------- budgets ---------- */

test('what a monthly budget does not spend is there the next month', async () => {
  await budget(groceries, { amount: { period: 'monthly', amountMinor: 40_000 } });
  await add({ amountMinor: -20_000, categoryId: groceries.id });

  expect(await line(groceries, '2026-02')).toMatchObject({
    startingMinor: 60_000,
    spentMinor: 0,
    availableMinor: 60_000,
    yearMinor: 480_000,
  });
  expect((await line(groceries, '2027-01'))?.availableMinor).toBe(40_000);
});

test('overspending a monthly budget has to be earned back; an annual one draws down', async () => {
  await budget(groceries, { amount: { period: 'monthly', amountMinor: 10_000 } });
  await budget(transport, { amount: { period: 'annual', amountMinor: 120_000 } });
  await add({ amountMinor: -30_000, categoryId: groceries.id });
  await add({ amountMinor: -30_000, categoryId: transport.id });

  const available = async (category: Category) =>
    Promise.all(
      ['2026-01', '2026-02', '2026-03'].map(
        async (month) => (await line(category, month))?.availableMinor,
      ),
    );

  expect(await available(groceries)).toEqual([-20_000, -10_000, 0]);
  expect(await available(transport)).toEqual([90_000, 90_000, 90_000]);
});

test('every expense in the month is on the page, budgeted or not', async () => {
  await budget(groceries, { amount: { period: 'monthly', amountMinor: 40_000 } });
  await add({ amountMinor: -5_000, categoryId: groceries.id });
  await add({ amountMinor: 1_000, categoryId: groceries.id, description: 'Refund' });
  await add({ amountMinor: -700, categoryId: transport.id });
  await add({ amountMinor: -300 });
  await add({ amountMinor: 200_000, categoryId: income.id });
  await add({ amountMinor: -999, categoryId: transport.id, postedAt: '2026-02-01' });

  const month = await view('2026-01');
  expect(month.lines[0]?.spentMinor).toBe(4_000);
  expect(month.other.spentMinor).toBe(1_000);
  expect(month.other.categories.map((item) => [item.categoryName, item.spentMinor])).toEqual([
    ['Transport', 700],
    [null, 300],
  ]);
  expect(month.spentMinor).toBe(5_000);
  expect(month.incomeToDateMinor).toBe(200_000);
  expect(month.plannedToDateMinor).toBe(40_000);
});

test('a change applies to the whole year, from a month, or from next January', async () => {
  const amounts = async () =>
    Promise.all(
      ['2026-01', '2026-06', '2027-01'].map(
        async (month) => (await line(groceries, month))?.amountMinor,
      ),
    );

  await budget(groceries, { amount: { period: 'monthly', amountMinor: 400 } });
  await budget(groceries, {
    month: '2026-06',
    scope: 'month',
    amount: { period: 'monthly', amountMinor: 500 },
  });
  expect(await amounts()).toEqual([400, 500, 500]);

  await budget(groceries, {
    month: '2026-06',
    scope: 'next-year',
    amount: { period: 'monthly', amountMinor: 600 },
  });
  expect(await amounts()).toEqual([400, 500, 600]);
  expect((await view('2026-06')).settings[0]?.next?.month).toBe('2027-01');

  await budget(groceries, {
    month: '2026-06',
    scope: 'year',
    amount: { period: 'monthly', amountMinor: 450 },
  });
  expect(await amounts()).toEqual([450, 450, 600]);
});

test('correcting a year that is over leaves the current one alone', async () => {
  const { budgets } = app.repositories;
  const set = (month: string, amountMinor: number, currentYear: number) =>
    budgets.assign(
      groceries.id,
      {
        month,
        scope: 'year',
        amount: { period: 'monthly', amountMinor },
      },
      currentYear,
    );

  await set('2025-01', 400, 2025);
  await set('2025-08', 300, 2026);

  expect((await line(groceries, '2025-03'))?.amountMinor).toBe(300);
  expect((await line(groceries, '2026-03'))?.amountMinor).toBe(400);
});

test('a stopped budget keeps its history and its spending moves to other', async () => {
  await budget(groceries, { amount: { period: 'monthly', amountMinor: 400 } });
  await budget(groceries, { month: '2026-03', scope: 'month', amount: null });
  await add({ amountMinor: -50, categoryId: groceries.id, postedAt: '2026-03-02' });

  expect(await line(groceries, '2026-02')).toBeDefined();
  expect(await line(groceries, '2026-03')).toBeUndefined();
  expect((await view('2026-03')).other.spentMinor).toBe(50);
});

test('spending from before a budget started does not count against it', async () => {
  await add({ amountMinor: -9_000, categoryId: groceries.id, postedAt: '2026-02-01' });
  await budget(groceries, {
    month: '2026-06',
    scope: 'month',
    amount: { period: 'monthly', amountMinor: 400 },
  });

  expect((await line(groceries, '2026-06'))?.availableMinor).toBe(400);
});

test('income cannot be budgeted, and a budgeted category cannot become income', async () => {
  const refused = await request('PUT', `/budgets/${income.id}`, {
    month: '2026-01',
    scope: 'year',
    amount: { period: 'monthly', amountMinor: 1 },
  });
  expect(refused.status).toBe(400);

  await budget(groceries, { amount: { period: 'monthly', amountMinor: 400 } });
  const changed = await request('PATCH', `/categories/${groceries.id}`, { kind: 'income' });
  expect(changed.status).toBe(409);
});

/* ---------- other currencies ---------- */

async function euroAccount(): Promise<Account> {
  await app.repositories.exchangeRates.save('2026-01-15', new Map([['EUR', 0.8]]));
  return app.repositories.accounts.create({ bank: 'N26', name: 'Euro', currency: 'EUR' });
}

test('foreign amounts keep their own figure and are totalled in pounds', async () => {
  const euros = await euroAccount();
  await add({ amountMinor: -1_000 });
  const foreign = await add({ accountId: euros.id, amountMinor: -999 });
  const unknown = await add({ accountId: euros.id, amountMinor: -50, postedAt: '2026-01-16' });

  expect(foreign).toMatchObject({ amountMinor: -999, currency: 'EUR', homeAmountMinor: -799 });
  expect(unknown).toMatchObject({ exchangeRate: null, homeAmountMinor: null });
  expect((await list()).totals).toEqual({
    inMinor: 0,
    outMinor: -1_799,
    netMinor: -1_799,
    unconvertedCount: 1,
  });
  const sorted = await list('?sort=amountMinor&direction=asc');
  expect(sorted.items.map((item) => item.amountMinor)).toEqual([-1_000, -999, -50]);

  const account = await app.repositories.accounts.get(euros.id);
  expect(account).toMatchObject({ balanceMinor: -1_049, homeBalanceMinor: -839 });
});

test('foreign spending counts against a budget at the rate of its day', async () => {
  const euros = await euroAccount();
  await budget(groceries, { amount: { period: 'monthly', amountMinor: 400 } });
  await add({ accountId: euros.id, amountMinor: -100, categoryId: groceries.id });
  await add({
    accountId: euros.id,
    amountMinor: -100,
    categoryId: groceries.id,
    postedAt: '2026-01-20',
  });

  expect((await line(groceries, '2026-01'))?.spentMinor).toBe(80);
  expect((await view('2026-01')).unconvertedCount).toBe(1);
});

test('money exchanged between two accounts can be suggested, paired and taken apart', async () => {
  const euros = await euroAccount();
  const out = await add({ accountId: euros.id, amountMinor: -10_000, categoryId: groceries.id });
  const into = await add({ amountMinor: 7_900, postedAt: '2026-01-16' });
  const unrelated = await add({ amountMinor: 6_000 });

  expect((await app.repositories.transactions.get(into.id))?.suggestedTransfer).toMatchObject({
    id: out.id,
    amountMinor: -10_000,
    currency: 'EUR',
  });

  const refused = await request('POST', `/transactions/${out.id}/transfer`, {
    otherId: unrelated.id,
  });
  expect(refused.status).toBe(400);

  const before = await balances();
  await request('POST', `/transactions/${out.id}/transfer`, { otherId: into.id });
  expect(await balances()).toEqual(before);
  expect((await list()).totals).toMatchObject({ inMinor: 6_000, outMinor: 0 });
  const refusedChange = await request('PATCH', `/accounts/${euros.id}`, { currency: 'GBP' });
  expect(refusedChange.status).toBe(400);

  await request('DELETE', `/transactions/${out.id}/transfer`);
  const apart = await app.repositories.transactions.get(into.id);
  expect(apart).toMatchObject({ transfer: null, amountMinor: 7_900 });
  expect(apart?.splits).toMatchObject([{ categoryId: null, amountMinor: 7_900 }]);
  expect(await balances()).toEqual(before);
});

test('deleting one side of an exchange leaves the other balanced in its own currency', async () => {
  const euros = await euroAccount();
  const out = await add({ accountId: euros.id, amountMinor: -10_000 });
  const into = await add({ amountMinor: 7_900 });
  await request('POST', `/transactions/${out.id}/transfer`, { otherId: into.id });

  await request('DELETE', `/accounts/${euros.id}`);
  const left = await app.repositories.transactions.get(into.id);
  expect(left).toMatchObject({ amountMinor: 7_900, transfer: null });
  expect(left?.splits).toMatchObject([{ amountMinor: 7_900 }]);
});
