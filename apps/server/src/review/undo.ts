import type { AuditActor, Decision, RuleInput } from '@finai/shared';

import type { DecisionEffect, DecisionRecord } from '../db/repositories/decisions.js';
import type { Repositories } from '../db/repositories/index.js';
import { toRuleInput } from '../db/repositories/rules.js';
import type { CategoryState } from '../db/repositories/transactions.js';

/** Something has changed since that undoing would trample on. */
export class UndoError extends Error {
  readonly statusCode = 409;
}

/**
 * Puts back what a decision changed, as far as that still makes sense: a
 * transaction that has been given another category since is left as it is.
 */
export async function undoDecision(
  repositories: Repositories,
  id: string,
  actor: AuditActor,
): Promise<Decision | null> {
  const decision = await repositories.decisions.record(id);
  if (!decision) return null;
  if (decision.status === 'undone') throw new UndoError('That has already been undone.');
  if (decision.status === 'superseded') {
    throw new UndoError('Something newer has replaced that decision, so there is nothing to undo.');
  }

  await revert(repositories, decision);
  await repositories.decisions.markUndone(id);
  await repositories.decisions.closeOrphans();
  await repositories.audit.record({
    actor,
    ...subjectOf(decision),
    action: 'update',
    summary: `Undid: ${decision.summary}`,
  });

  return repositories.decisions.get(id);
}

async function revert(repositories: Repositories, decision: DecisionRecord): Promise<void> {
  const { transactions, rules, categories, decisions } = repositories;

  switch (decision.kind) {
    case 'categorize':
      await restore(repositories, decision.effects);
      return;

    case 'pair_transfer': {
      const [leg, other] = legs(decision);
      const current = await transactions.get(leg.id);
      if (current?.transfer?.id !== other.id) return;

      await transactions.unpairTransfer(leg.id);
      // Undoing it means it is not a transfer, so it should not be offered again.
      await transactions.dismissTransfer(leg.id, other.id);
      await restore(repositories, decision.effects);
      return;
    }

    case 'keep_separate': {
      const [leg, other] = legs(decision);
      await transactions.undismissTransfer(leg.id, other.id);
      return;
    }

    case 'create_rule': {
      const { ruleId } = decision;
      if (ruleId === null) return;

      // Includes rows from later imports, which the decision does not list.
      const before = await decisions.beforeRule(ruleId);
      for (const transactionId of await rules.transactionIds(ruleId)) {
        const transaction = await transactions.get(transactionId);
        if (!transaction) continue;
        await putBack(
          repositories,
          transactionId,
          before.get(transactionId) ?? {
            splits: [{ categoryId: null, amountMinor: transaction.amountMinor }],
            ruleId: null,
          },
          ruleId,
        );
      }
      await rules.delete(ruleId);
      return;
    }

    case 'update_rule': {
      const { ruleId, ruleBefore, ruleAfter } = decision;
      const current = ruleId === null ? null : await rules.get(ruleId);
      if (!current || !ruleBefore) return;
      if (JSON.stringify(toRuleInput(current)) !== JSON.stringify(ruleAfter)) {
        throw new UndoError('That rule has been changed again since. Undo the newer change first.');
      }
      if (!(await hasCategory(repositories, ruleBefore))) {
        throw new UndoError('The category that rule used to have no longer exists.');
      }
      await rules.update(current.id, ruleBefore);
      await restore(repositories, decision.effects);
      return;
    }

    case 'delete_rule': {
      const { ruleId, ruleBefore } = decision;
      if (ruleId === null || !ruleBefore || (await rules.get(ruleId))) return;
      if (!(await hasCategory(repositories, ruleBefore))) {
        throw new UndoError('The category that rule used no longer exists.');
      }
      await rules.create(ruleBefore, { id: ruleId, createdAt: null });
      await restore(repositories, decision.effects);
      return;
    }

    case 'create_category':
      // Its transactions become uncategorized, and rules that use it go with it.
      if (decision.categoryId !== null) await categories.delete(decision.categoryId);
      return;
  }
}

async function restore(repositories: Repositories, effects: DecisionEffect[]): Promise<void> {
  for (const effect of effects) {
    const current = await repositories.transactions.get(effect.id);
    if (!current || current.transfer || current.categoryId !== effect.afterCategoryId) continue;
    await putBack(repositories, effect.id, effect.before);
  }
}

/** Restores a transaction, leaving out any rule or category that has since been deleted. */
async function putBack(
  { transactions, rules, categories }: Repositories,
  id: string,
  { splits, ruleId }: CategoryState,
  deletingRuleId: string | null = null,
): Promise<void> {
  const existing = new Set((await categories.list()).map((category) => category.id));
  const usable = splits.map((split) => ({
    ...split,
    categoryId:
      split.categoryId !== null && existing.has(split.categoryId) ? split.categoryId : null,
  }));
  const rule = ruleId === null || ruleId === deletingRuleId ? null : await rules.get(ruleId);
  await transactions.setCategory(id, { splits: usable, ruleId: rule?.id ?? null });
}

async function hasCategory({ categories }: Repositories, rule: RuleInput): Promise<boolean> {
  return rule.categoryId === null || (await categories.get(rule.categoryId)) !== null;
}

function legs(decision: DecisionRecord): [DecisionEffect, DecisionEffect] {
  const [leg, other] = decision.effects;
  if (!leg || !other) throw new UndoError('One of those transactions no longer exists.');
  return [leg, other];
}

function subjectOf(decision: DecisionRecord): {
  entity: 'rule' | 'category' | 'transaction';
  entityId: string;
} {
  if (decision.ruleId !== null) return { entity: 'rule', entityId: decision.ruleId };
  if (decision.kind === 'create_category') {
    return { entity: 'category', entityId: decision.categoryId ?? decision.id };
  }
  return { entity: 'transaction', entityId: decision.effects[0]?.id ?? decision.id };
}
