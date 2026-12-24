import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type {
  Account,
  ReviewRun,
  ReviewRunSummary,
  Page,
  Subscription,
  SubscriptionInput,
  SubscriptionPreview,
  Transaction,
  TransactionPage,
} from '@finai/shared';
import { MockLanguageModelV4 } from 'ai/test';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, expect, test } from 'vitest';

import { buildApp } from '../app.js';
import { loadConfig } from '../config.js';
import { findCandidates } from './candidates.js';
import { addCycles, isOverdue, nextPayment } from './cycle.js';

type ToolCall = [name: string, input: object];

let script: (() => ToolCall[])[];
let app: FastifyInstance;
let dataDir: string;
let account: Account;

beforeEach(async () => {
  script = [];
  dataDir = await mkdtemp(join(tmpdir(), 'finai-subscriptions-'));
  app = await buildApp(
    loadConfig({
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      DATA_DIR: dataDir,
      DATABASE_URL: ':memory:',
      CONNECTION_SYNC_INTERVAL_MINUTES: '0',
    }),
    new MockLanguageModelV4({
      doGenerate: () => {
        const calls = script.shift()?.() ?? [];
        return Promise.resolve({
          content:
            calls.length === 0
              ? [{ type: 'text' as const, text: 'Done.' }]
              : calls.map(([toolName, input], index) => ({
                  type: 'tool-call' as const,
                  toolCallId: `${toolName}-${String(index)}`,
                  toolName,
                  input: JSON.stringify(input),
                })),
          finishReason: { unified: calls.length === 0 ? 'stop' : 'tool-calls', raw: undefined },
          usage: {
            inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
            outputTokens: { total: 1, text: 1, reasoning: undefined },
          },
          warnings: [],
        });
      },
    }),
  );
  account = await app.repositories.accounts.create({ bank: 'Monzo', name: 'Current' });
});

afterEach(async () => {
  await app.close();
  await rm(dataDir, { recursive: true, force: true });
});

const add = (postedAt: string, description: string, amountMinor: number): Promise<Transaction> =>
  app.repositories.transactions.create({
    accountId: account.id,
    postedAt,
    description,
    amountMinor,
  });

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

const APPLECARE: SubscriptionInput = {
  name: 'AppleCare',
  amountMinor: 1_699,
  currency: 'GBP',
  cycle: { unit: 'month', count: 1 },
  nextPaymentAt: null,
  notes: null,
  pattern: 'apple\\.com',
  accountId: null,
  minAmountMinor: 1_500,
  maxAmountMinor: 2_000,
};
const DEVELOPER: SubscriptionInput = {
  ...APPLECARE,
  name: 'Apple Developer',
  amountMinor: 7_900,
  cycle: { unit: 'year', count: 1 },
  minAmountMinor: 7_500,
  maxAmountMinor: 9_000,
};

async function create(input: Partial<SubscriptionInput> = {}): Promise<Subscription> {
  const { status, body } = await request<Subscription>('POST', '/subscriptions', {
    ...APPLECARE,
    ...input,
  });
  expect(status).toBe(201);
  return body;
}

async function get(id: string): Promise<Subscription> {
  return (await request<Subscription>('GET', `/subscriptions/${id}`)).body;
}

async function paymentDates(id: string): Promise<string[]> {
  const { body } = await request<TransactionPage>('GET', `/transactions?subscriptionId=${id}`);
  return body.items.map((item) => item.postedAt);
}

/** Two subscriptions and three purchases, all from Apple. */
async function appleHistory(): Promise<void> {
  await add('2025-05-14', 'apple.com/uk', -7_900);
  await add('2025-09-02', 'apple.com/uk', -8_500);
  await add('2026-05-15', 'apple.com/uk', -7_900);
  await add('2026-06-01', 'APPLE.COM/BILL', -129_900);
  await add('2026-08-19', 'APPLE.COM/BILL LONDON', -1_699);
  await add('2026-08-25', 'APPLE.COM/BILL LONDON', -1_800);
  await add('2026-09-21', 'APPLE.COM/BILL LONDON', -1_699);
  await add('2026-10-19', 'APPLE.COM/BILL LONDON', -1_699);
}

test('dates and cycles', () => {
  const monthly = { unit: 'month', count: 1 } as const;
  const yearly = { unit: 'year', count: 1 } as const;
  expect(addCycles('2026-01-31', monthly)).toBe('2026-02-28');
  expect(addCycles('2024-02-29', yearly)).toBe('2025-02-28');
  expect(addCycles('2026-12-28', { unit: 'week', count: 2 })).toBe('2027-01-11');

  expect(nextPayment(monthly, '2026-03-10', null, '2026-12-01')).toBe('2026-04-10');
  expect(nextPayment(monthly, null, '2026-01-31', '2026-03-05')).toBe('2026-03-31');
  expect(nextPayment(yearly, null, '2027-04-01', '2026-03-05')).toBe('2027-04-01');
  expect(nextPayment(monthly, null, null, '2026-03-05')).toBeNull();

  expect(isOverdue(monthly, '2026-03-10', '2026-03-15')).toBe(false);
  expect(isOverdue(monthly, '2026-03-10', '2026-03-25')).toBe(true);
});

test('two subscriptions and ordinary purchases from one merchant are told apart', async () => {
  await appleHistory();
  const care = await create();
  const developer = await create(DEVELOPER);

  expect(await paymentDates(care.id)).toEqual(['2026-10-19', '2026-09-21', '2026-08-19']);
  // The £85 purchase fits the limits too, but came four months after a yearly charge.
  expect(await paymentDates(developer.id)).toEqual(['2026-05-15', '2025-05-14']);
  expect(await get(developer.id)).toMatchObject({
    paymentCount: 2,
    totalPaidHomeMinor: 15_800,
    nextPaymentAt: '2027-05-15',
    homeMonthlyMinor: 658,
    homeYearlyMinor: 7_900,
  });
});

test('a payment is linked when it arrives', async () => {
  const care = await create();
  await request('POST', '/transactions', {
    accountId: account.id,
    postedAt: '2026-11-19',
    description: 'APPLE.COM/BILL',
    amountMinor: -1_699,
  });
  await app.reviewer.idle();
  expect(await paymentDates(care.id)).toEqual(['2026-11-19']);
});

test('what is linked or unlinked by hand stays that way', async () => {
  await appleHistory();
  const care = await create();
  const [newest] = (
    await request<TransactionPage>('GET', `/transactions?subscriptionId=${care.id}`)
  ).body.items;
  const cheaper = await add('2026-07-19', 'APPLE.COM/BILL', -999);

  await request('DELETE', `/subscriptions/${care.id}/transactions/${newest?.id ?? ''}`);
  await request('PUT', `/subscriptions/${care.id}/transactions/${cheaper.id}`);
  await request('PATCH', `/subscriptions/${care.id}`, { maxAmountMinor: 1_900 });

  expect(await paymentDates(care.id)).toEqual(['2026-09-21', '2026-08-19', '2026-07-19']);

  // Moving one takes it from where it was.
  const other = await create({ name: 'Other', pattern: null });
  await request('PUT', `/subscriptions/${other.id}/transactions/${cheaper.id}`);
  expect(await paymentDates(other.id)).toEqual(['2026-07-19']);
  expect(await paymentDates(care.id)).toEqual(['2026-09-21', '2026-08-19']);
});

test('a preview says what would be linked and changes nothing', async () => {
  await appleHistory();
  await create(DEVELOPER);
  const { body } = await request<SubscriptionPreview>('POST', '/subscriptions/preview', {
    pattern: 'apple',
    accountId: null,
    minAmountMinor: null,
    maxAmountMinor: 9_000,
    cycle: { unit: 'month', count: 1 },
  });
  expect(body.rows.map((row) => row.outcome)).toEqual([
    'link',
    'link',
    'too-soon',
    'link',
    'other-subscription',
    'link',
    'other-subscription',
  ]);
  expect(body.linkCount).toBe(4);

  const bad = await request('POST', '/subscriptions/preview', {
    ...body,
    pattern: '(',
    accountId: null,
    minAmountMinor: null,
    maxAmountMinor: null,
    cycle: { unit: 'month', count: 1 },
  });
  expect(bad.status).toBe(400);
});

test('archiving stops the cost but still notices a new charge', async () => {
  await appleHistory();
  const care = await create();
  await request('POST', `/subscriptions/${care.id}/status`, { status: 'archived' });
  expect(await get(care.id)).toMatchObject({ status: 'archived', chargedSinceArchived: false });

  await add('2099-01-01', 'APPLE.COM/BILL', -1_699);
  app.reviewer.start();
  await app.reviewer.idle();
  expect((await get(care.id)).chargedSinceArchived).toBe(true);
});

const suggestion = ({ nextPaymentAt: _, ...input }: SubscriptionInput) => ({
  ...input,
  reason: 'Charged on about the 19th of every month.',
  confidence: 90,
});

test('a search through history makes suggestions, which are not repeated once dismissed', async () => {
  await appleHistory();
  script = [
    () => [
      ['suggest_subscription', suggestion(APPLECARE)],
      ['suggest_subscription', { ...suggestion(APPLECARE), name: 'Nothing', pattern: 'zzz' }],
    ],
  ];
  expect((await request('POST', '/subscriptions/scan')).status).toBe(202);
  await app.reviewer.idle();

  const { body: found } = await request<Subscription[]>('GET', '/subscriptions');
  expect(found).toMatchObject([
    { name: 'AppleCare', status: 'suggested', confidence: 90, paymentCount: 3 },
  ]);
  const { body: runs } = await request<Page<ReviewRunSummary>>('GET', '/review/runs');
  expect(runs.items[0]).toMatchObject({ kind: 'subscriptions', status: 'done' });

  const id = found[0]?.id ?? '';
  await request('POST', `/subscriptions/${id}/status`, { status: 'dismissed' });
  expect((await request<Subscription[]>('GET', '/subscriptions')).body).toEqual([]);

  script = [() => [['suggest_subscription', suggestion(APPLECARE)]]];
  await request('POST', '/subscriptions/scan');
  await app.reviewer.idle();
  const { body: again } = await request<Page<ReviewRunSummary>>('GET', '/review/runs');
  const { body: run } = await request<ReviewRun>('GET', `/review/runs/${again.items[0]?.id ?? ''}`);
  expect(JSON.stringify(run.transcript)).toContain('already known, as dismissed');
});

test('a review can suggest one, but not change what is the user’s own', async () => {
  const live = await create({ name: 'Mine', pattern: 'mine' });
  script = [
    () => [
      ['update_subscription', { subscriptionId: live.id, amountMinor: 1 }],
      ['suggest_subscription', suggestion(APPLECARE)],
    ],
  ];
  await request('POST', '/transactions', {
    accountId: account.id,
    postedAt: '2026-11-19',
    description: 'APPLE.COM/BILL',
    amountMinor: -1_699,
  });
  await app.reviewer.idle();

  expect((await get(live.id)).amountMinor).toBe(1_699);
  const { body } = await request<Subscription[]>('GET', '/subscriptions');
  expect(body.map((item) => [item.name, item.status])).toEqual([
    ['AppleCare', 'suggested'],
    ['Mine', 'live'],
  ]);

  // Something added by hand has first claim on its payments.
  const mine = await create({ name: 'My own AppleCare' });
  expect(await paymentDates(mine.id)).toEqual(['2026-11-19']);
});

test('regular charges are found by size and spacing', async () => {
  await appleHistory();
  await add('2026-01-03', 'TESCO STORES 1234', -2_300);
  await add('2026-01-05', 'TESCO STORES 1234', -2_400);
  const { candidates, others } = findCandidates(await app.repositories.transactions.ruleSubjects());

  expect(candidates.map(({ merchant, cycle }) => [merchant, cycle.unit])).toContainEqual([
    'apple com',
    'month',
  ]);
  expect(others.map((item) => item.merchant)).toContain('tesco stores');
});
