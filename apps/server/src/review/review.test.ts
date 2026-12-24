import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type {
  Account,
  Category,
  CsvMapping,
  Decision,
  DecisionPage,
  Page,
  ReviewRun,
  ReviewRunSummary,
  ReviewStatus,
  Rule,
  RuleInput,
  Transaction,
} from '@finai/shared';
import { asSchema, type ToolSet } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, expect, test } from 'vitest';

import { buildApp } from '../app.js';
import { createTools } from '../assistant/tools.js';
import { loadConfig } from '../config.js';
import { takeBatch } from './batch.js';
import { matching } from './matching.js';

type GenerateResult = Awaited<ReturnType<MockLanguageModelV4['doGenerate']>>;
type ToolCall = [name: string, input: object];

/**
 * Plays the model. Each entry answers one request with tool calls, worked out
 * when it is asked because ids are not known before; an empty one, or running
 * out of them, ends its turn.
 */
let script: (() => Promise<ToolCall[]> | ToolCall[])[];
let model: MockLanguageModelV4;
let app: FastifyInstance;
let dataDir: string;
let current: Account;
let savings: Account;
let chat: ToolSet;

beforeEach(async () => {
  script = [];
  model = new MockLanguageModelV4({
    doGenerate: async () => answer((await script.shift()?.()) ?? []),
  });
  await start(model);
});

afterEach(async () => {
  await app.close();
  await rm(dataDir, { recursive: true, force: true });
});

async function start(withModel?: MockLanguageModelV4): Promise<void> {
  dataDir = await mkdtemp(join(tmpdir(), 'finai-review-'));
  app = await buildApp(
    loadConfig({
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      DATA_DIR: dataDir,
      DATABASE_URL: ':memory:',
      CONNECTION_SYNC_INTERVAL_MINUTES: '0',
    }),
    withModel,
  );
  current = await app.repositories.accounts.create({ bank: 'Monzo', name: 'Current' });
  savings = await app.repositories.accounts.create({ bank: 'Marcus', name: 'Savings' });
  chat = createTools(app.repositories, { source: 'chat' });
}

function answer(calls: ToolCall[]): GenerateResult {
  return {
    content:
      calls.length === 0
        ? [{ type: 'text', text: 'Done.' }]
        : calls.map(([toolName, input], index) => ({
            type: 'tool-call',
            toolCallId: `${toolName}-${String(index)}`,
            toolName,
            input: JSON.stringify(input),
          })),
    finishReason: { unified: calls.length === 0 ? 'stop' : 'tool-calls', raw: undefined },
    usage: {
      inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined },
      outputTokens: { total: 5, text: 5, reasoning: undefined },
    },
    warnings: [],
  };
}

const CSV_MAPPING: CsvMapping = {
  dateColumn: 'Date',
  dateFormat: 'iso',
  descriptionColumn: 'Description',
  amountMode: 'single',
  amountColumn: 'Amount',
  debitColumn: '',
  creditColumn: '',
  invertAmount: false,
  notesColumn: '',
  externalIdColumn: '',
  balanceColumn: '',
  feeColumn: '',
};

/** Imports rows the way the import dialog does, and waits for the review of them. */
async function importRows(
  rows: [date: string, description: string, amount: string][],
  account = current,
): Promise<void> {
  const csv = [['Date', 'Description', 'Amount'], ...rows].map((row) => row.join(',')).join('\n');
  const response = await app.inject({
    method: 'POST',
    url: '/api/imports/commit',
    payload: { csv, mapping: CSV_MAPPING, accountId: account.id },
  });
  expect(response.statusCode).toBe(201);
  await app.reviewer.idle();
}

async function category(name: string): Promise<Category> {
  const found = (await app.repositories.categories.list()).find((item) => item.name === name);
  if (!found) throw new Error(`No category called ${name}`);
  return found;
}

async function row(description: string): Promise<Transaction> {
  const { items } = await app.repositories.transactions.list({ search: description });
  const found = items.find((item) => item.description === description);
  if (!found) throw new Error(`No transaction called ${description}`);
  return found;
}

async function categoryOf(description: string): Promise<string | null> {
  return (await row(description)).categoryName;
}

async function get<T>(url: string): Promise<T> {
  return (await app.inject({ method: 'GET', url: `/api${url}` })).json();
}

async function decisions(status = 'open'): Promise<Decision[]> {
  return (await get<DecisionPage>(`/decisions?status=${status}`)).items;
}

async function undo(decision: Decision | undefined): Promise<number> {
  const url = `/api/decisions/${decision?.id ?? ''}/undo`;
  return (await app.inject({ method: 'POST', url })).statusCode;
}

/** Runs one of the chat's tools as the model would. */
async function say<T>(name: string, input: object): Promise<T> {
  const tool = chat[name];
  const checked = await asSchema(tool?.inputSchema).validate?.(input);
  if (!checked?.success) throw new Error(`Invalid arguments for ${name}`);
  const result: unknown = await tool?.execute?.(checked.value, {
    toolCallId: 'test',
    messages: [],
    context: undefined,
  });
  return JSON.parse(result as string) as T;
}

async function categorize(
  description: string,
  name: string,
  confidence: number,
): Promise<ToolCall> {
  const [transaction, target] = [await row(description), await category(name)];
  return [
    'categorize_transactions',
    {
      items: [
        { transactionId: transaction.id, categoryId: target.id, confidence, reason: 'Looks it.' },
      ],
    },
  ];
}

async function addRule(pattern: string, name: string, confidence = 90): Promise<ToolCall> {
  return [
    'create_rule',
    {
      name: pattern,
      pattern,
      categoryId: (await category(name)).id,
      confidence,
      reason: 'Always the same.',
    },
  ];
}

/* ---------- pieces ---------- */

test('a batch is cut back to whole days, unless one day is bigger than a batch', () => {
  const days = (...counts: number[]) =>
    counts.flatMap((count, day) =>
      Array.from({ length: count }, () => ({ postedAt: `2026-01-0${String(day + 1)}` })),
    );

  expect(takeBatch(days(2, 2), 5)).toHaveLength(4);
  expect(takeBatch(days(2, 2), 4)).toHaveLength(4);
  expect(takeBatch(days(2, 3, 4), 6)).toHaveLength(5);
  expect(takeBatch(days(9), 6)).toHaveLength(6);
  expect(takeBatch([], 6)).toHaveLength(0);
});

test('a pattern that would run forever is refused rather than hanging the server', async () => {
  await app.repositories.transactions.create({
    accountId: current.id,
    postedAt: '2026-01-01',
    description: `${'a'.repeat(60)}!`,
    amountMinor: -100,
  });
  const rows = await app.repositories.transactions.ruleSubjects();
  const anywhere = { direction: null, accountId: null, minAmountMinor: null, maxAmountMinor: null };

  expect(() => matching({ pattern: '(a+)+$', ...anywhere }, rows)).toThrow('too long');
  expect(() => matching({ pattern: '(', ...anywhere }, rows)).toThrow('Invalid regular expression');
});

/* ---------- reviewing an import ---------- */

test('an import is reviewed: a rule for what repeats, a decision for the rest', async () => {
  script = [
    async () => [await addRule('tesco', 'Groceries', 95)],
    async () => [await categorize('ODD SHOP', 'Shopping', 40)],
  ];
  await importRows([
    ['2026-01-01', 'TESCO 1', '-10.00'],
    ['2026-01-02', 'TESCO 2', '-12.00'],
    ['2026-01-02', 'ODD SHOP', '-5.00'],
  ]);

  expect(await categoryOf('TESCO 1')).toBe('Groceries');
  expect((await row('TESCO 2')).rule?.name).toBe('tesco');
  expect(await categoryOf('ODD SHOP')).toBe('Shopping');

  const open = await decisions();
  expect(open.map(({ kind, confidence }) => [kind, confidence])).toEqual([
    ['categorize', 40],
    ['create_rule', 95],
  ]);
  expect(open[1]?.transactions.map((item) => item.to)).toEqual(['Groceries', 'Groceries']);
  expect((await get<Rule[]>('/rules'))[0]?.transactionCount).toBe(2);

  const status = await get<ReviewStatus>('/review');
  expect(status).toMatchObject({ running: false, pending: 0, unresolved: 0, openDecisions: 2 });
});

test('a saved rule runs before the assistant looks, and adds no decision of its own', async () => {
  script = [async () => [await addRule('tesco', 'Groceries')]];
  await importRows([['2026-01-01', 'TESCO 1', '-10.00']]);
  const calls = model.doGenerateCalls.length;

  await importRows([['2026-02-01', 'TESCO 2', '-10.00']]);

  const prompt = JSON.stringify(model.doGenerateCalls[calls]?.prompt);
  expect(prompt).toContain('byRule');
  expect(await categoryOf('TESCO 2')).toBe('Groceries');
  expect(await decisions()).toHaveLength(1);
});

test('rules never touch transactions from before', async () => {
  await app.repositories.transactions.create({
    accountId: current.id,
    postedAt: '2025-01-01',
    description: 'TESCO OLD',
    amountMinor: -100,
  });
  script = [async () => [await addRule('tesco', 'Groceries')]];
  await importRows([['2026-01-01', 'TESCO NEW', '-10.00']]);

  expect(await categoryOf('TESCO NEW')).toBe('Groceries');
  expect(await categoryOf('TESCO OLD')).toBeNull();
});

test('the assistant is told what it left uncategorized', async () => {
  script = [() => [], async () => [await categorize('MYSTERY', 'Shopping', 20)]];
  await importRows([['2026-01-01', 'MYSTERY', '-10.00']]);

  expect(JSON.stringify(model.doGenerateCalls[1]?.prompt)).toContain('You are not finished');
  expect(await categoryOf('MYSTERY')).toBe('Shopping');
});

test('it gives up on a batch in the end, and says how much is left', async () => {
  await importRows([['2026-01-01', 'MYSTERY', '-10.00']]);

  expect(model.doGenerateCalls).toHaveLength(3);
  expect(await get<ReviewStatus>('/review')).toMatchObject({ pending: 0, unresolved: 1 });
});

test('a long import is reviewed in batches of whole days', async () => {
  await app.close();
  await rm(dataDir, { recursive: true, force: true });
  const seen: number[] = [];
  model = new MockLanguageModelV4({
    doGenerate: async ({ prompt }) => {
      const size = /This batch: (\d+)/.exec(JSON.stringify(prompt))?.[1];
      if (prompt.length === 2) seen.push(Number(size));
      return answer([]);
    },
  });
  await start(model);

  await importRows(
    Array.from({ length: 150 }, (_, index) => [
      `2026-01-0${String(1 + Math.floor(index / 40))}`,
      `SHOP ${String(index)}`,
      '-1.00',
    ]),
  );
  expect(seen).toEqual([80, 70]);
});

test('a transfer is paired straight away, even with a row from an earlier import', async () => {
  script = [async () => [await categorize('TO SAVINGS', 'Savings & investments', 50)]];
  await importRows([['2026-01-01', 'TO SAVINGS', '-500.00']]);

  script = [
    async () => [
      [
        'pair_transfers',
        {
          pairs: [
            {
              transactionId: (await row('FROM CURRENT')).id,
              otherId: (await row('TO SAVINGS')).id,
              confidence: 97,
              reason: 'Same amount a day apart.',
            },
          ],
        },
      ],
    ],
  ];
  await importRows([['2026-01-02', 'FROM CURRENT', '500.00']], savings);

  expect((await row('TO SAVINGS')).transfer?.description).toBe('FROM CURRENT');
  const [pairing, ...others] = await decisions();
  expect(pairing?.kind).toBe('pair_transfer');
  expect(others).toEqual([]);

  expect(await undo(pairing)).toBe(200);
  expect((await row('TO SAVINGS')).transfer).toBeNull();
  expect((await row('TO SAVINGS')).suggestedTransfer).toBeNull();
  expect(await categoryOf('TO SAVINGS')).toBe('Savings & investments');
});

test('what you decide during a review is not overridden', async () => {
  script = [
    async () => {
      const { id } = await row('MINE');
      const payload = { categoryId: (await category('Health')).id };
      await app.inject({ method: 'PATCH', url: `/api/transactions/${id}`, payload });
      return [await categorize('MINE', 'Shopping', 90), await addRule('mine', 'Shopping')];
    },
  ];
  await importRows([['2026-01-01', 'MINE', '-10.00']]);

  expect(await categoryOf('MINE')).toBe('Health');
});

test('a review cannot change anything outside its batch', async () => {
  await app.repositories.transactions.create({
    accountId: current.id,
    postedAt: '2025-01-01',
    description: 'OLD',
    amountMinor: -100,
  });
  script = [
    async () => [await categorize('OLD', 'Shopping', 90), await categorize('NEW', 'Shopping', 90)],
  ];
  await importRows([['2026-01-01', 'NEW', '-10.00']]);

  expect(await categoryOf('OLD')).toBeNull();
  expect(await categoryOf('NEW')).toBe('Shopping');
});

test('a failed review keeps its batch for the next one', async () => {
  script = [
    () => {
      throw new Error('The provider is down');
    },
  ];
  await importRows([['2026-01-01', 'SHOP', '-10.00']]);
  expect(await get<ReviewStatus>('/review')).toMatchObject({
    pending: 1,
    error: 'The provider is down',
  });

  script = [async () => [await categorize('SHOP', 'Shopping', 80)]];
  await app.inject({ method: 'POST', url: '/api/review' });
  await app.reviewer.idle();
  expect(await get<ReviewStatus>('/review')).toMatchObject({ pending: 0, error: null });
  expect(await categoryOf('SHOP')).toBe('Shopping');
});

test('without a key the rules still run and the rest waits', async () => {
  await app.close();
  await rm(dataDir, { recursive: true, force: true });
  await start();
  await say('create_rule', {
    name: 'Tesco',
    pattern: 'tesco',
    categoryId: (await category('Groceries')).id,
    reason: 'It is a supermarket.',
  });

  await importRows([
    ['2026-01-01', 'TESCO', '-10.00'],
    ['2026-01-01', 'OTHER', '-10.00'],
  ]);
  expect(await categoryOf('TESCO')).toBe('Groceries');
  expect(await get<ReviewStatus>('/review')).toMatchObject({ configured: false, pending: 2 });
});

test('every review keeps its conversation, a failed one included', async () => {
  script = [
    async () => [
      await categorize('SHOP', 'Shopping', 80),
      ['list_transactions', { search: 'shop' }],
      ['create_rule', { nonsense: true }],
    ],
  ];
  await importRows([['2026-01-01', 'SHOP', '-10.00']]);
  script = [
    () => [['list_rules', {}]],
    () => {
      throw new Error('The provider is down');
    },
  ];
  await importRows([['2026-01-02', 'OTHER', '-10.00']]);

  const { items } = await get<Page<ReviewRunSummary>>('/review/runs');
  expect(items.map((run) => [run.status, run.from, run.decisionCount, run.error])).toEqual([
    ['failed', '2026-01-02', 0, 'The provider is down'],
    ['done', '2026-01-01', 1, null],
  ]);

  const [failed, done] = await Promise.all(
    items.map((run) => get<ReviewRun>(`/review/runs/${run.id}`)),
  );
  expect(failed?.transcript.at(-1)).toMatchObject({ type: 'tool', name: 'list_rules' });
  expect(done?.transcript.map((entry) => entry.type)).toEqual([
    'prompt',
    'prompt',
    'tool',
    'tool',
    'tool',
    'text',
  ]);
  expect(done?.transcript[2]).toMatchObject({ output: '{"changed":1}', failed: false });
  expect(done?.transcript[4]).toMatchObject({ name: 'create_rule', failed: true });
  expect(done).toMatchObject({ inputTokens: 20, outputTokens: 10, unresolved: 0 });

  const [decision] = await decisions();
  expect(decision?.reviewRunId).toBe(done?.id);
});

test('its own unconfirmed guesses are marked as such, until you approve them', async () => {
  script = [async () => [await categorize('SHOP', 'Shopping', 35)]];
  await importRows([['2026-01-01', 'SHOP', '-10.00']]);

  const look = () => say<{ items: object[] }>('list_transactions', { search: 'shop' });
  expect((await look()).items[0]).toMatchObject({ yourUnconfirmedGuess: 35 });

  await say('resolve_decisions', {
    decisionIds: [(await decisions())[0]?.id],
    outcome: 'approved',
  });
  expect((await look()).items[0]).not.toHaveProperty('yourUnconfirmedGuess');
});

test('changes asked for at the same moment are not credited to each other', async () => {
  script = [async () => [await addRule('tesco', 'Groceries'), await addRule('uber', 'Transport')]];
  await importRows([
    ['2026-01-01', 'TESCO', '-10.00'],
    ['2026-01-01', 'UBER', '-10.00'],
  ]);

  const changed = (await decisions()).map(({ summary, transactions }) => [
    summary,
    transactions.map((item) => item.description),
  ]);
  expect(Object.fromEntries(changed)).toEqual({
    'Added the rule "tesco" for Groceries': ['TESCO'],
    'Added the rule "uber" for Transport': ['UBER'],
  });
});

/* ---------- undoing ---------- */

test('undoing a rule also uncategorizes what it did in later imports', async () => {
  script = [async () => [await addRule('amazon', 'Shopping', 60)]];
  await importRows([['2026-01-01', 'AMAZON 1', '-10.00']]);
  await importRows([['2026-02-01', 'AMAZON 2', '-10.00']]);
  expect(await categoryOf('AMAZON 2')).toBe('Shopping');

  expect(await undo((await decisions())[0])).toBe(200);
  expect(await categoryOf('AMAZON 1')).toBeNull();
  expect(await categoryOf('AMAZON 2')).toBeNull();
  expect(await get('/rules')).toEqual([]);
  expect(await undo((await decisions('undone'))[0])).toBe(409);
});

test('undoing a changed rule puts the old one back', async () => {
  script = [async () => [await addRule('uber', 'Transport')]];
  await importRows([['2026-01-01', 'UBER TRIP', '-10.00']]);
  const [rule] = await get<Rule[]>('/rules');

  script = [
    async () => [
      [
        'update_rule',
        {
          ruleId: rule?.id,
          categoryId: (await category('Eating out')).id,
          confidence: 30,
          reason: 'Uber Eats.',
        },
      ],
    ],
  ];
  await importRows([['2026-02-01', 'UBER EATS', '-10.00']]);
  expect(await categoryOf('UBER EATS')).toBe('Eating out');
  expect(await categoryOf('UBER TRIP')).toBe('Transport');

  expect(await undo((await decisions())[0])).toBe(200);
  expect((await get<Rule[]>('/rules'))[0]?.categoryName).toBe('Transport');
  expect(await categoryOf('UBER EATS')).toBe('Transport');
});

test('undoing a second thought goes back to how the transaction arrived', async () => {
  script = [
    async () => [await categorize('SHOP', 'Shopping', 50)],
    async () => [await categorize('SHOP', 'Health', 60)],
  ];
  await importRows([['2026-01-01', 'SHOP', '-10.00']]);

  const open = await decisions();
  expect(open).toHaveLength(1);
  await undo(open[0]);
  expect(await categoryOf('SHOP')).toBeNull();
});

test('approving takes decisions off the list, all at once above a confidence', async () => {
  script = [
    async () => [
      await categorize('SURE', 'Shopping', 95),
      await categorize('UNSURE', 'Shopping', 30),
    ],
  ];
  await importRows([
    ['2026-01-01', 'SURE', '-10.00'],
    ['2026-01-01', 'UNSURE', '-11.00'],
  ]);

  await app.inject({
    method: 'POST',
    url: '/api/decisions/approve',
    payload: { minConfidence: 90, createdBefore: new Date().toISOString() },
  });
  expect((await decisions()).map((decision) => decision.confidence)).toEqual([30]);
  expect((await decisions('approved')).map((decision) => decision.confidence)).toEqual([95]);
});

/* ---------- correcting it ---------- */

test('changing a category yourself closes the decision about it', async () => {
  script = [async () => [await categorize('SHOP', 'Shopping', 50)]];
  await importRows([['2026-01-01', 'SHOP', '-10.00']]);

  await app.inject({
    method: 'PATCH',
    url: `/api/transactions/${(await row('SHOP')).id}`,
    payload: { categoryId: (await category('Health')).id },
  });
  expect(await decisions()).toEqual([]);
  expect(await decisions('superseded')).toHaveLength(1);
});

test('a correction in the chat is not a decision, and later reviews are told about it', async () => {
  script = [async () => [await categorize('GREGGS', 'Groceries', 50)]];
  await importRows([['2026-01-01', 'GREGGS', '-10.00']]);

  await say('categorize_transactions', {
    items: [
      {
        transactionId: (await row('GREGGS')).id,
        categoryId: (await category('Eating out')).id,
        reason: 'Greggs is lunch, not groceries.',
      },
    ],
  });
  expect(await categoryOf('GREGGS')).toBe('Eating out');
  expect(await decisions()).toEqual([]);
  expect((await decisions('superseded'))[0]?.note).toBe('Greggs is lunch, not groceries.');

  const calls = model.doGenerateCalls.length;
  await importRows([['2026-02-01', 'PRET', '-4.00']]);
  const prompt = JSON.stringify(model.doGenerateCalls[calls]?.prompt);
  expect(prompt).toContain('Greggs is lunch, not groceries.');
});

test('the chat can fix a rule and bring earlier transactions into line', async () => {
  script = [async () => [await addRule('costa', 'Groceries')]];
  await importRows([
    ['2026-01-01', 'COSTA 1', '-3.00'],
    ['2026-01-02', 'COSTA 2', '-3.00'],
  ]);
  const [rule] = await get<Rule[]>('/rules');
  const reason = 'Costa is a coffee shop.';

  const eatingOut = (await category('Eating out')).id;
  await say('update_rule', { ruleId: rule?.id, categoryId: eatingOut, reason });
  expect(await categoryOf('COSTA 1')).toBe('Groceries');
  expect(await decisions()).toEqual([]);

  const applied = await say<{ changed: number }>('apply_rule', {
    ruleId: rule?.id,
    transactionIds: [(await row('COSTA 1')).id],
    reason,
  });
  expect(applied.changed).toBe(1);
  expect(await categoryOf('COSTA 1')).toBe('Eating out');
  expect(await categoryOf('COSTA 2')).toBe('Groceries');

  await say('apply_rule', { ruleId: rule?.id, reason });
  expect(await categoryOf('COSTA 2')).toBe('Eating out');
});

test('guidance categorizes nothing itself, but every review reads it and cannot change it', async () => {
  const said = 'Payments to Sam are rent on the 1st, otherwise groceries.';
  await say('add_guidance', { name: 'Sam', note: said });
  const [guidance] = await get<Rule[]>('/rules');
  expect(guidance).toMatchObject({ pattern: null, categoryId: null, note: said });

  script = [
    async () => [
      ['delete_rule', { ruleId: guidance?.id, confidence: 90, reason: 'Unneeded.' }],
      await categorize('SAM', 'Groceries', 80),
    ],
  ];
  await importRows([['2026-01-05', 'SAM', '-10.00']]);

  expect(JSON.stringify(model.doGenerateCalls[0]?.prompt)).toContain(said);
  expect(await get<Rule[]>('/rules')).toHaveLength(1);

  await say('update_rule', { ruleId: guidance?.id, note: 'Sam moved out.', reason: 'Told me so.' });
  expect((await get<Rule[]>('/rules'))[0]?.note).toBe('Sam moved out.');
  await expect(
    say('update_rule', { ruleId: guidance?.id, pattern: 'sam', reason: 'Half a rule.' }),
  ).rejects.toThrow('needs a category');
});

test('a rule can be limited to an amount and an account', async () => {
  const rule = { pattern: 'apple', reason: 'Told me so.' };
  await say('create_rule', {
    ...rule,
    name: 'iCloud',
    minAmountMinor: 299,
    maxAmountMinor: 299,
    accountId: current.id,
    categoryId: (await category('Bills & utilities')).id,
  });
  await importRows([
    ['2026-01-01', 'APPLE EXACT', '-2.99'],
    ['2026-01-01', 'APPLE REFUND', '2.99'],
    ['2026-01-01', 'APPLE BELOW', '-2.98'],
    ['2026-01-01', 'APPLE ABOVE', '-3.00'],
  ]);
  await importRows([['2026-01-01', 'APPLE ELSEWHERE', '-2.99']], savings);

  expect(await categoryOf('APPLE EXACT')).toBe('Bills & utilities');
  expect(await categoryOf('APPLE REFUND')).toBe('Bills & utilities');
  expect(await categoryOf('APPLE BELOW')).toBeNull();
  expect(await categoryOf('APPLE ABOVE')).toBeNull();
  expect(await categoryOf('APPLE ELSEWHERE')).toBeNull();

  const [saved] = await get<Rule[]>('/rules');
  const preview = (limits: object) =>
    say<{ total: number }>('preview_rule', { pattern: 'apple', ...limits });
  expect((await preview({ minAmountMinor: 299 })).total).toBe(4);
  expect((await preview({ maxAmountMinor: 298 })).total).toBe(1);

  // null lifts a limit; leaving it out keeps it.
  await say('update_rule', { ruleId: saved?.id, maxAmountMinor: null, reason: 'Prices rise.' });
  expect((await get<Rule[]>('/rules'))[0]).toMatchObject({
    minAmountMinor: 299,
    maxAmountMinor: null,
    accountId: current.id,
  });
  await expect(
    say('update_rule', { ruleId: saved?.id, maxAmountMinor: 100, reason: 'Backwards.' }),
  ).rejects.toThrow('nothing would match');
});

test('a decision from before rules had amounts can still be undone', async () => {
  script = [async () => [await addRule('uber', 'Transport')]];
  await importRows([['2026-01-01', 'UBER 1', '-10.00']]);
  const [rule] = await get<Rule[]>('/rules');
  const old = { name: 'uber', pattern: 'uber', note: null, direction: null, accountId: null };
  const { categoryId } = rule as Rule;
  await app.repositories.decisions.create({
    kind: 'update_rule',
    confidence: 80,
    summary: 'Changed the rule',
    reason: 'An older version of the app made this.',
    reviewRunId: (await decisions())[0]?.reviewRunId ?? '',
    ruleId: rule?.id ?? null,
    ruleBefore: { ...old, name: 'before', categoryId } as RuleInput,
    ruleAfter: { ...old, categoryId } as RuleInput,
    effects: [],
  });

  expect(await undo((await decisions())[0])).toBe(200);
  expect((await get<Rule[]>('/rules'))[0]).toMatchObject({ name: 'before', minAmountMinor: null });
});

test('a rule keeps its note, and a review is shown it', async () => {
  await say('create_rule', {
    name: 'Boots',
    pattern: 'boots',
    note: 'Always prescriptions.',
    categoryId: (await category('Health')).id,
    reason: 'Told me so.',
  });
  await importRows([['2026-01-05', 'BOOTS', '-10.00']]);

  expect(JSON.stringify(model.doGenerateCalls[0]?.prompt)).toContain('Always prescriptions.');
  expect(await categoryOf('BOOTS')).toBe('Health');
});

test('the chat can approve, clear and undo decisions', async () => {
  script = [
    async () => [
      await categorize('A', 'Shopping', 10),
      await categorize('B', 'Shopping', 20),
      await categorize('C', 'Shopping', 30),
    ],
  ];
  await importRows([
    ['2026-01-01', 'A', '-1.00'],
    ['2026-01-01', 'B', '-2.00'],
    ['2026-01-01', 'C', '-3.00'],
  ]);
  const [a, b, c] = (await decisions()).map((decision) => decision.id);

  await say('resolve_decisions', { decisionIds: [a], outcome: 'approved' });
  await say('resolve_decisions', { decisionIds: [b], outcome: 'obsolete' });
  await say('undo_decisions', { decisionIds: [c] });

  expect(await decisions()).toEqual([]);
  expect(await categoryOf('A')).toBe('Shopping');
  expect(await categoryOf('B')).toBe('Shopping');
  expect(await categoryOf('C')).toBeNull();
});

test('deleting a rule or a category closes decisions that depended on it', async () => {
  script = [
    async () => [await addRule('tesco', 'Groceries'), await categorize('SHOP', 'Shopping', 50)],
  ];
  await importRows([
    ['2026-01-01', 'TESCO', '-10.00'],
    ['2026-01-01', 'SHOP', '-10.00'],
  ]);
  const [rule] = await get<Rule[]>('/rules');

  await app.inject({ method: 'DELETE', url: `/api/rules/${rule?.id ?? ''}` });
  expect(await categoryOf('TESCO')).toBe('Groceries');
  expect((await decisions()).map((decision) => decision.kind)).toEqual(['categorize']);

  const shopping = await category('Shopping');
  await app.inject({ method: 'DELETE', url: `/api/categories/${shopping.id}` });
  expect(await decisions()).toEqual([]);
});
