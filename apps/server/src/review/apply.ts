import type { Repositories } from '../db/repositories/index.js';
import { type AutomaticRule, isAutomatic } from '../db/repositories/rules.js';
import type { RuleSubject } from '../db/repositories/transactions.js';
import { matching } from './matching.js';

/** Keeps the number of ids in one query within what SQLite accepts. */
const CHUNK = 500;

/**
 * Runs every rule over the given transactions; the newest one that matches wins.
 *
 * Only touches rows that are uncategorized or that a rule categorized, so it can
 * be repeated after a rule changes without undoing a choice made by hand. A row
 * its rule no longer matches goes back to being uncategorized.
 */
export async function applyRules(repositories: Repositories, ids: string[]): Promise<number> {
  const rules = (await repositories.rules.list()).filter(isAutomatic);
  let changed = 0;

  for (let start = 0; start < ids.length; start += CHUNK) {
    const rows = (await repositories.transactions.ruleSubjects(ids.slice(start, start + CHUNK)))
      .filter(canCategorize)
      .filter((row) => row.categoryId === null || row.ruleId !== null);
    const winners = pickRules(rules, rows);

    for (const row of rows) {
      const rule = winners.get(row.id) ?? null;
      const categoryId = rule?.categoryId ?? null;
      if (categoryId === row.categoryId && (rule?.id ?? null) === row.ruleId) continue;

      await repositories.transactions.setCategory(row.id, {
        splits: [{ categoryId, amountMinor: row.amountMinor }],
        ruleId: rule?.id ?? null,
      });
      changed += 1;
    }
  }

  return changed;
}

/** Transfers and splits have no single category, and adjustments are not purchases. */
export function canCategorize(row: RuleSubject): boolean {
  return row.kind === 'normal' && row.splitCount === 1;
}

function pickRules(rules: AutomaticRule[], rows: RuleSubject[]): Map<string, AutomaticRule> {
  const winners = new Map<string, AutomaticRule>();
  for (const rule of rules) {
    const undecided = rows.filter((row) => !winners.has(row.id));
    if (undecided.length === 0) break;
    try {
      for (const row of matching(rule, undecided)) winners.set(row.id, rule);
    } catch {
      // Patterns are checked before they are saved. One that still fails on new
      // data matches nothing, rather than stopping everything behind it.
    }
  }
  return winners;
}
