import { expect, test } from 'vitest';

import { amountIn, type Assignment, budgetToDate, nextChange, yearTotal } from './schedule.js';

function monthly(effectiveMonth: string, amountMinor: number | null): Assignment {
  return { effectiveMonth, period: 'monthly', amountMinor };
}

function annual(effectiveMonth: string, amountMinor: number | null): Assignment {
  return { effectiveMonth, period: 'annual', amountMinor };
}

const budgeted = (schedule: Assignment[], month: string) =>
  budgetToDate(schedule, month)?.budgetedMinor;

test('a monthly budget adds up through the year and starts again in January', () => {
  const schedule = [monthly('2026-01', 400)];

  expect(budgeted(schedule, '2026-01')).toBe(400);
  expect(budgeted(schedule, '2026-02')).toBe(800);
  expect(budgeted(schedule, '2026-12')).toBe(4_800);
  expect(budgeted(schedule, '2027-01')).toBe(400);
});

test('an annual budget is all there from January', () => {
  const schedule = [annual('2026-01', 2_000)];

  expect(budgeted(schedule, '2026-01')).toBe(2_000);
  expect(budgeted(schedule, '2026-12')).toBe(2_000);
  expect(budgeted(schedule, '2027-03')).toBe(2_000);
});

test('an annual budget is planned a month at a time without losing a penny', () => {
  const schedule = [annual('2026-01', 1_000)];

  expect(budgetToDate(schedule, '2026-01')?.plannedMinor).toBe(83);
  expect(budgetToDate(schedule, '2026-12')?.plannedMinor).toBe(1_000);
});

test('a change partway through leaves the earlier months as they were', () => {
  const schedule = [monthly('2026-01', 400), monthly('2026-06', 500)];

  expect(budgeted(schedule, '2026-05')).toBe(2_000);
  expect(budgeted(schedule, '2026-06')).toBe(2_500);
  expect(yearTotal(schedule, '2026-02')).toBe(5 * 400 + 7 * 500);
});

test('a budget has nothing before it starts or after it stops', () => {
  const schedule = [monthly('2026-03', 100), monthly('2026-06', null)];

  expect(amountIn(schedule, '2026-02')).toBeNull();
  expect(budgetToDate(schedule, '2026-04')).toMatchObject({
    startMonth: '2026-03',
    budgetedMinor: 200,
  });
  expect(budgetToDate(schedule, '2026-06')).toBeNull();
  expect(yearTotal(schedule, '2026-03')).toBe(300);
});

test('switching to annual gives the new total; switching to monthly keeps a share', () => {
  expect(budgeted([monthly('2026-01', 100), annual('2026-04', 2_400)], '2026-04')).toBe(2_400);
  expect(budgeted([annual('2026-01', 2_400), monthly('2026-04', 100)], '2026-04')).toBe(700);
});

test('the next change skips rows that alter nothing', () => {
  const schedule = [monthly('2026-01', 400), monthly('2026-05', 400), monthly('2027-01', 450)];

  expect(nextChange(schedule, '2026-02')).toEqual({
    month: '2027-01',
    amount: { period: 'monthly', amountMinor: 450 },
  });
  expect(nextChange(schedule, '2027-01')).toBeNull();
});
