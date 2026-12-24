import { expect, test, vi } from 'vitest';

import { openMemoryDatabase } from '../db/client.js';
import { createRepositories } from '../db/repositories/index.js';
import { createFixer, RateError } from './fixer.js';
import { RateService } from './service.js';

const log = { info: () => undefined, warn: vi.fn() };

async function setUp(source: (date: string) => Promise<Map<string, number>>) {
  const repositories = createRepositories(openMemoryDatabase().db);
  const pounds = await repositories.accounts.create({ bank: 'A', name: 'Pounds' });
  const dollars = await repositories.accounts.create({ bank: 'A', name: 'USD', currency: 'USD' });
  const add = (accountId: string, postedAt: string, amountMinor = -100) =>
    repositories.transactions.create({ accountId, postedAt, amountMinor, description: 'x' });
  const asked: string[] = [];
  const service = new RateService({
    repository: repositories.exchangeRates,
    source: (date) => {
      asked.push(date);
      return source(date);
    },
    log,
    pauseMs: 0,
  });
  return { repositories, service, asked, add, pounds, dollars };
}

test('only asks for days with a foreign amount, once each, and for today', async () => {
  const { service, asked, add, pounds, dollars } = await setUp(() =>
    Promise.resolve(new Map([['USD', 0.75]])),
  );
  await add(dollars.id, '2026-01-02');
  await add(dollars.id, '2026-01-02T10:00:00Z');
  await add(dollars.id, '2026-01-03', 0);
  await add(dollars.id, '2099-01-01');
  await add(pounds.id, '2026-01-04');

  await Promise.all([service.ensure(), service.ensure()]);
  expect(asked).toEqual(['latest', '2026-01-02']);
  await service.ensure();
  expect(asked).toHaveLength(2);
});

test('tries again when it asked too fast, and gives up quietly on anything else', async () => {
  let failures = 2;
  const { service, asked } = await setUp(() => {
    if (failures-- > 0) return Promise.reject(new RateError('slow down', true));
    return Promise.reject(new RateError('used up', false));
  });
  await service.ensure();
  expect(asked).toEqual(['latest', 'latest', 'latest']);
  expect(log.warn).toHaveBeenCalledWith({ reason: 'used up', fetched: 0 }, expect.any(String));
});

test('rates against the euro are turned into rates against the pound', async () => {
  const body = vi.fn().mockResolvedValueOnce({ success: true, rates: { GBP: 0.8, USD: 1.6 } });
  body.mockResolvedValueOnce({ success: false, error: { code: 106, type: 'rate_limit_reached' } });
  vi.stubGlobal(
    'fetch',
    vi.fn(() => Promise.resolve({ json: body })),
  );
  const fixer = createFixer('https://fixer.test', 'secret');
  const { signal } = new AbortController();

  const rates = await fixer('latest', signal);
  expect(rates.get('USD')).toBeCloseTo(0.5);
  expect(rates.get('EUR')).toBe(0.8);

  const error = await fixer('latest', signal).catch((reason: unknown) => reason);
  expect(error).toMatchObject({ temporary: true });
  expect(String(error)).not.toContain('secret');
  vi.unstubAllGlobals();
});
