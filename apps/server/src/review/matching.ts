import { createContext, Script } from 'node:vm';

import type { RuleInput } from '@finai/shared';

import type { RuleSubject } from '../db/repositories/transactions.js';

/** Far longer than any sensible pattern needs, even over years of transactions. */
const TIMEOUT_MS = 500;

/**
 * A model writes the patterns, and some regular expressions take effectively
 * forever on the wrong input. Node cannot interrupt one it runs directly, which
 * would hang the whole server, but it can when the pattern runs in a context
 * with a timeout.
 */
const sandbox = createContext(Object.create(null) as object);
const testAll = new Script(`(() => {
  const pattern = new RegExp(source, 'i');
  return JSON.stringify(JSON.parse(texts).map((row) => row.some((text) => pattern.test(text))));
})()`);

/** Throws when the pattern is invalid or too slow, saying which. */
function testPattern(source: string, texts: string[][]): boolean[] {
  Object.assign(sandbox, { source, texts: JSON.stringify(texts) });
  try {
    return JSON.parse(
      testAll.runInContext(sandbox, { timeout: TIMEOUT_MS }) as string,
    ) as boolean[];
  } catch (error) {
    const { code, message } = error as NodeJS.ErrnoException;
    throw new Error(
      code === 'ERR_SCRIPT_EXECUTION_TIMEOUT'
        ? 'That pattern takes too long to run. Avoid nested repetition such as (a+)+.'
        : message,
      { cause: error },
    );
  }
}

/**
 * The rows a rule matches, whatever category they already have. Limits are in the
 * home currency, so a row whose exchange rate is unknown matches no rule with one.
 */
export function matching(
  rule: Omit<RuleInput, 'name' | 'note' | 'categoryId' | 'pattern'> & { pattern: string },
  rows: RuleSubject[],
): RuleSubject[] {
  const eligible = rows.filter(
    (row) =>
      (rule.minAmountMinor === null || sizeOf(row) >= rule.minAmountMinor) &&
      (rule.maxAmountMinor === null || sizeOf(row) <= rule.maxAmountMinor) &&
      (rule.accountId === null || row.accountId === rule.accountId) &&
      (rule.direction === null || (rule.direction === 'in') === row.amountMinor > 0),
  );
  const hits = testPattern(
    rule.pattern,
    eligible.map((row) => [row.description, ...(row.notes === null ? [] : [row.notes])]),
  );
  return eligible.filter((_, index) => hits[index]);
}

/** NaN compares false with everything, which is what an unknown amount should do. */
function sizeOf(row: RuleSubject): number {
  return Math.abs(row.homeAmountMinor ?? NaN);
}
