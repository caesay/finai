import type {
  AuditChange,
  AuditEntity,
  BudgetAssignmentInput,
  Category,
  CategoryKind,
  DecisionKind,
  Rule,
  RuleInput,
  Subscription,
  SubscriptionInput,
  Transaction,
  TransactionSplitInput,
} from '@finai/shared';

import { assignBudget } from '../budgets/assign.js';
import type { DecisionEffect, DecisionInput, Resolution } from '../db/repositories/decisions.js';
import type { Repositories } from '../db/repositories/index.js';
import { isAutomatic, toRuleInput } from '../db/repositories/rules.js';
import type { CategoryState, RuleSubject } from '../db/repositories/transactions.js';
import {
  createSubscription,
  deleteSubscription,
  setPayment,
  setSubscriptionStatus,
  updateSubscription,
} from '../subscriptions/service.js';
import { applyRules, canCategorize } from './apply.js';
import { matching } from './matching.js';

const AUDITED_RULE_FIELDS = [
  'name',
  'pattern',
  'note',
  'direction',
  'accountName',
  'minAmountMinor',
  'maxAmountMinor',
  'categoryName',
] as const;

/** Why the assistant did something. Every action has to come with one. */
export interface Judgement {
  reason: string;
  /** Only when it decided by itself, which is what reviewing an import is. */
  confidence?: number | undefined;
}

/**
 * Where the assistant is acting from, which decides what it may touch.
 *
 * Reviewing an import, it may only change the batch in front of it, and rules it
 * writes apply to that batch at once. Chatting, the user is directing it, so it
 * may change anything, and rules leave existing transactions alone until they
 * are applied to some explicitly.
 */
export type Scope =
  { source: 'chat' } | { source: 'review'; runId: string; batch: ReadonlySet<string> };

/**
 * Everything the assistant can change. Each method takes effect immediately and
 * writes to the audit log.
 *
 * What it does while reviewing an import is also recorded as a decision, for the
 * user to approve or undo. What it does in the chat is what the user asked for,
 * so it is not; it closes the decisions it replaces instead, keeping the reason
 * on them for later reviews to learn from.
 */
export class AssistantActions {
  constructor(
    private readonly repositories: Repositories,
    private readonly scope: Scope,
  ) {}

  async categorize(
    transactionId: string,
    categoryId: string,
    judgement: Judgement,
  ): Promise<{ changed: boolean }> {
    const transaction = await this.writable(transactionId);
    const category = await this.category(categoryId);

    if (transaction.categoryId === categoryId) return { changed: false };
    await this.setCategories(
      transaction,
      [{ categoryId, amountMinor: transaction.amountMinor }],
      category.name,
      judgement,
    );
    return { changed: true };
  }

  async split(
    transactionId: string,
    splits: TransactionSplitInput[],
    judgement: Judgement,
  ): Promise<void> {
    const transaction = await this.writable(transactionId);
    const names = await Promise.all(
      splits.map(async (split) =>
        split.categoryId === null ? 'uncategorized' : (await this.category(split.categoryId)).name,
      ),
    );
    await this.setCategories(transaction, splits, names.join(' + '), judgement);
  }

  async pairTransfer(id: string, otherId: string, judgement: Judgement): Promise<Transaction> {
    const transaction = await this.writable(id);
    const other = await this.transaction(otherId);
    if (this.scope.source === 'review' && (await this.isDismissed(id, otherId))) {
      throw new Error('The user has already said those two are not a transfer.');
    }

    const paired = await this.repositories.transactions.pairTransfer(id, otherId);
    await this.settle([id, otherId], 'everything', judgement);
    await this.repositories.reviewQueue.remove([id, otherId]);

    const [from, to] = transaction.amountMinor < 0 ? [transaction, other] : [other, transaction];
    await this.decide('pair_transfer', judgement, {
      summary: `Paired "${transaction.description}" as a transfer from ${accountLabel(from)} to ${accountLabel(to)}`,
      effects: [transaction, other].map((row) => ({
        id: row.id,
        before: stateOf(row),
        afterCategoryId: null,
        from: describeCategories(row),
        to: 'transfer',
      })),
      audit: { entity: 'transaction', entityId: id },
    });
    return paired;
  }

  /** Records that two rows are separate, so they stop being offered as a transfer. */
  async keepSeparate(id: string, otherId: string, judgement: Judgement): Promise<void> {
    const transaction = await this.writable(id);
    const other = await this.transaction(otherId);
    if (await this.isDismissed(id, otherId)) return;

    await this.repositories.transactions.dismissTransfer(id, otherId);
    await this.decide('keep_separate', judgement, {
      summary: `Kept "${transaction.description}" and "${other.description}" as separate transactions, not a transfer`,
      effects: [transaction, other].map((row) => ({
        id: row.id,
        before: stateOf(row),
        afterCategoryId: row.categoryId,
        from: describeCategories(row),
        to: describeCategories(row),
      })),
      audit: { entity: 'transaction', entityId: id },
    });
  }

  /** Chat only: a review does not see transfers that are already paired. */
  async unpairTransfer(id: string, judgement: Judgement): Promise<Transaction> {
    const transaction = await this.writable(id);
    const separated = await this.repositories.transactions.unpairTransfer(id);
    if (!separated || !transaction.transfer) throw new Error('That is not a transfer.');

    const otherId = transaction.transfer.id;
    // Otherwise it would be suggested as a transfer again straight away.
    await this.repositories.transactions.dismissTransfer(id, otherId);
    await this.settle([id, otherId], 'everything', judgement);
    await this.audit(`Unpaired the transfer "${transaction.description}"`, {
      entity: 'transaction',
      entityId: id,
    });
    return separated;
  }

  async createRule(input: RuleInput, judgement: Judgement): Promise<RuleOutcome> {
    await this.checkRule(input);
    const { result: rule, effects } = await this.rerunRules(() =>
      this.repositories.rules.create(input),
    );
    await this.decide('create_rule', judgement, {
      summary: `Added the rule "${rule.name}"${rule.categoryName === null ? '' : ` for ${rule.categoryName}`}`,
      ruleId: rule.id,
      ruleAfter: toRuleInput(rule),
      effects,
      audit: { entity: 'rule', entityId: rule.id, action: 'create' },
    });
    return { rule, changed: effects.map((effect) => effect.id) };
  }

  async updateRule(
    id: string,
    changes: Partial<RuleInput>,
    judgement: Judgement,
  ): Promise<RuleOutcome> {
    const before = await this.writableRule(id);
    const input = { ...toRuleInput(before), ...changes };
    await this.checkRule(input);

    const { result: rule, effects } = await this.rerunRules(
      async () => (await this.repositories.rules.update(id, input)) as Rule,
    );
    // Within a review the earlier decision stays open: approving a change to a
    // rule says nothing about whether the rule should have been added.
    if (this.scope.source === 'chat') {
      await this.repositories.decisions.supersedeRule(id, this.resolution(judgement));
    }
    await this.decide('update_rule', judgement, {
      summary: `Changed the rule "${rule.name}"`,
      ruleId: id,
      ruleBefore: toRuleInput(before),
      ruleAfter: toRuleInput(rule),
      effects,
      audit: {
        entity: 'rule',
        entityId: id,
        changes: AUDITED_RULE_FIELDS.filter((field) => before[field] !== rule[field]).map(
          (field) => ({
            field,
            from: before[field]?.toString() ?? null,
            to: rule[field]?.toString() ?? null,
          }),
        ),
      },
    });
    return { rule, changed: effects.map((effect) => effect.id) };
  }

  /** Transactions reviewed earlier keep the category the rule gave them. */
  async deleteRule(id: string, judgement: Judgement): Promise<{ changed: string[] }> {
    const rule = await this.writableRule(id);
    const { effects } = await this.rerunRules(async () => {
      // Once the rule is gone nothing says these rows were its doing, so they
      // have to be let go first for another rule to be able to take them.
      const own = (await this.batchSubjects()).filter((row) => row.ruleId === id);
      for (const row of own) await this.repositories.transactions.setCategory(row.id, none(row));
      await this.repositories.rules.delete(id);
    });
    await this.repositories.decisions.supersedeRule(id, this.resolution(judgement));
    await this.decide('delete_rule', judgement, {
      summary: `Deleted the rule "${rule.name}"`,
      ruleId: id,
      ruleBefore: toRuleInput(rule),
      effects,
      audit: { entity: 'rule', entityId: id, action: 'delete' },
    });
    return { changed: effects.map((effect) => effect.id) };
  }

  /**
   * Applies a rule to existing transactions, replacing whatever category they
   * have. Chat only: an import never reaches back over history.
   */
  async applyRule(
    id: string,
    target: { transactionIds?: string[]; from?: string; to?: string; onlyUncategorized?: boolean },
    judgement: Judgement,
  ): Promise<{ changed: number; alreadyRight: number; skipped: string[] }> {
    if (this.scope.source === 'review') throw new Error('Rules never apply to past transactions.');
    const rule = await this.rule(id);
    if (!isAutomatic(rule)) {
      throw new Error('That rule is guidance, with no pattern to apply. Categorize directly.');
    }
    const wanted = target.transactionIds ? new Set(target.transactionIds) : null;

    const rows = matching(rule, await this.repositories.transactions.ruleSubjects()).filter(
      (row) =>
        (wanted === null || wanted.has(row.id)) &&
        (target.from === undefined || row.postedAt.slice(0, 10) >= target.from) &&
        (target.to === undefined || row.postedAt.slice(0, 10) <= target.to) &&
        (target.onlyUncategorized !== true || row.categoryId === null),
    );
    const usable = rows.filter(canCategorize);
    const changing = usable.filter((row) => row.categoryId !== rule.categoryId);

    for (const row of changing) {
      await this.repositories.transactions.setCategory(row.id, {
        splits: [{ categoryId: rule.categoryId, amountMinor: row.amountMinor }],
        // Undoing a rule uncategorizes what it categorized. That would lose the
        // category this replaces, so such a row is treated as chosen by hand.
        ruleId: row.categoryId === null ? rule.id : null,
      });
      await this.settle([row.id], 'category', judgement);
    }

    if (changing.length > 0) {
      await this.audit(`Applied the rule "${rule.name}" to ${countOf(changing.length)}`, {
        entity: 'rule',
        entityId: id,
      });
    }

    const usableIds = new Set(usable.map((row) => row.id));
    return {
      changed: changing.length,
      alreadyRight: usable.length - changing.length,
      skipped: [...(wanted ?? rows.map((row) => row.id))].filter((rowId) => !usableIds.has(rowId)),
    };
  }

  async createCategory(
    input: { name: string; kind?: CategoryKind; color?: string },
    judgement: Judgement,
  ): Promise<Category> {
    await this.checkName(input.name);
    const category = await this.repositories.categories.create(input);
    await this.decide('create_category', judgement, {
      summary: `Created the ${category.kind} category ${category.name}`,
      categoryId: category.id,
      effects: [],
      audit: { entity: 'category', entityId: category.id, action: 'create' },
    });
    return category;
  }

  /** Chat only, like everything about categories except adding one. */
  async updateCategory(
    id: string,
    changes: { name?: string; kind?: CategoryKind; color?: string },
  ): Promise<Category> {
    const before = await this.category(id);
    if (changes.name !== undefined) await this.checkName(changes.name, id);
    if (changes.kind === 'income' && (await this.repositories.budgets.hasBudget(id))) {
      throw new Error(`${before.name} has a budget, so it cannot become income.`);
    }

    const category = (await this.repositories.categories.update(id, changes)) as Category;
    await this.audit(`Updated category ${category.name}`, {
      entity: 'category',
      entityId: id,
      changes: (['name', 'color', 'kind'] as const)
        .filter((field) => before[field] !== category[field])
        .map((field) => ({ field, from: before[field], to: category[field] })),
    });
    return category;
  }

  /** Only an unused category, so that nothing is lost that cannot be put back. */
  async deleteCategory(id: string): Promise<void> {
    const category = await this.category(id);
    const { total } = await this.repositories.transactions.list({ categoryId: id, pageSize: 1 });
    if (total > 0) {
      throw new Error(`${category.name} still has ${countOf(total)}. Move them first.`);
    }
    const rules = (await this.repositories.rules.list()).filter((rule) => rule.categoryId === id);
    if (rules.length > 0) {
      throw new Error(
        `Rules still use ${category.name}: ${rules.map((rule) => rule.name).join(', ')}. Change or delete them first.`,
      );
    }
    if (await this.repositories.budgets.hasBudget(id)) {
      throw new Error(
        `${category.name} has a budget, now or in the past, that would be lost with it. Only the user can delete it, on the Categories page.`,
      );
    }

    await this.repositories.categories.delete(id);
    await this.repositories.decisions.closeOrphans();
    await this.audit(`Deleted category ${category.name}`, {
      entity: 'category',
      entityId: id,
      action: 'delete',
    });
  }

  /**
   * Chat only. Budgets are the user's plans rather than the assistant's opinion,
   * so a review neither sees nor sets them.
   */
  async assignBudget(categoryId: string, input: BudgetAssignmentInput): Promise<void> {
    if (this.scope.source === 'review') throw new Error('Only the user can set a budget.');
    await assignBudget(this.repositories, categoryId, input, 'assistant');
  }

  /** A suggestion when it was the assistant's own idea; live when the user asked for it. */
  async addSubscription(input: SubscriptionInput, judgement: Judgement): Promise<Subscription> {
    const known = (await this.repositories.subscriptions.list()).find(
      (item) => item.name.toLowerCase() === input.name.toLowerCase(),
    );
    if (this.scope.source === 'chat') {
      if (known && known.status !== 'dismissed') {
        throw new Error(`There is already one called ${known.name} (${known.id}).`);
      }
      return createSubscription(this.repositories, input, 'assistant');
    }

    const { reason, confidence } = judgement;
    if (confidence === undefined) throw new Error('A suggestion needs a confidence.');
    if (known) {
      throw new Error(`${known.name} (${known.id}) is already known, as ${known.status}.`);
    }
    const suggested = await createSubscription(this.repositories, input, 'assistant', {
      reason,
      confidence,
    });
    if (suggested.paymentCount === 0) {
      await this.repositories.subscriptions.delete(suggested.id);
      throw new Error(
        'That matches no payment that is still free, so there is nothing to show for it. Check it with preview_subscription.',
      );
    }
    return suggested;
  }

  /** On its own the assistant may only improve what it suggested itself. */
  async updateSubscription(id: string, changes: Partial<SubscriptionInput>): Promise<Subscription> {
    const subscription = await this.subscription(id);
    if (this.scope.source === 'review' && subscription.status !== 'suggested') {
      throw new Error(`${subscription.name} is the user's own, so only they can have it changed.`);
    }
    return updateSubscription(this.repositories, id, changes, 'assistant');
  }

  async linkPayment(id: string, transactionId: string): Promise<{ changed: boolean }> {
    const subscription = await this.subscription(id);
    const transaction = await this.transaction(transactionId);
    if (transaction.subscription?.id === id) return { changed: false };

    if (this.scope.source === 'review') {
      if (transaction.subscription) {
        throw new Error(`That is already a payment for ${transaction.subscription.name}.`);
      }
      const links = await this.repositories.subscriptions.links();
      if (links.some((link) => link.subscriptionId === id && link.postingId === transactionId)) {
        throw new Error(
          `The user has already said that is not a payment for ${subscription.name}.`,
        );
      }
    }
    await setPayment(this.repositories, id, transactionId, true, 'assistant');
    return { changed: true };
  }

  /** The rest is chat only. */
  async unlinkPayment(id: string, transactionId: string): Promise<void> {
    await setPayment(this.repositories, id, transactionId, false, 'assistant');
  }

  async setSubscriptionStatus(
    id: string,
    status: 'live' | 'archived' | 'dismissed',
  ): Promise<Subscription> {
    return setSubscriptionStatus(this.repositories, id, status, 'assistant');
  }

  async deleteSubscription(id: string): Promise<void> {
    await deleteSubscription(this.repositories, id, 'assistant');
  }

  /* ---------- helpers ---------- */

  private async subscription(id: string): Promise<Subscription> {
    const subscription = await this.repositories.subscriptions.get(id);
    if (!subscription) throw new Error(`No subscription with id ${id}`);
    return subscription;
  }

  private resolution({ reason }: Judgement): Resolution {
    return this.scope.source === 'chat' ? { by: 'user', note: reason } : { by: 'assistant' };
  }

  private async setCategories(
    transaction: Transaction,
    splits: TransactionSplitInput[],
    label: string,
    judgement: Judgement,
  ): Promise<void> {
    // Changing its mind within a review is one decision, and undoing it should
    // go back to how the transaction arrived rather than to the first guess.
    const earlier =
      this.scope.source === 'review'
        ? await this.repositories.decisions.openCategorization(transaction.id)
        : null;
    const effect = earlier?.effects.find((item) => item.id === transaction.id);

    await this.repositories.transactions.setCategory(transaction.id, { splits, ruleId: null });
    await this.settle([transaction.id], 'category', judgement);

    await this.decide('categorize', judgement, {
      summary: `Categorized "${transaction.description}" as ${label}`,
      categoryId: splits.length === 1 ? (splits[0]?.categoryId ?? null) : null,
      effects: [
        {
          id: transaction.id,
          before: effect?.before ?? stateOf(transaction),
          afterCategoryId: splits.length === 1 ? (splits[0]?.categoryId ?? null) : null,
          from: effect ? effect.from : describeCategories(transaction),
          to: label,
        },
      ],
      audit: {
        entity: 'transaction',
        entityId: transaction.id,
        changes: [{ field: 'category', from: describeCategories(transaction), to: label }],
      },
    });
  }

  /** Makes a change to the rules and reports what that did to the batch. */
  private async rerunRules<T>(
    change: () => Promise<T>,
  ): Promise<{ result: T; effects: DecisionEffect[] }> {
    const before = await this.batchSubjects();
    const result = await change();
    if (before.length === 0) return { result, effects: [] };

    await applyRules(
      this.repositories,
      before.map((row) => row.id),
    );
    const after = new Map((await this.batchSubjects()).map((row) => [row.id, row]));

    const effects = before.flatMap((row) => {
      const now = after.get(row.id);
      if (!now || now.categoryId === row.categoryId) return [];
      return [toEffect(row, now.categoryId, now.categoryName)];
    });
    return { result, effects };
  }

  /** The rows of the batch that are still the assistant's to change. */
  private async batchSubjects(): Promise<RuleSubject[]> {
    if (this.scope.source === 'chat') return [];
    const waiting = new Set((await this.repositories.reviewQueue.list()).map((row) => row.id));
    return this.repositories.transactions.ruleSubjects(
      [...this.scope.batch].filter((id) => waiting.has(id)),
    );
  }

  private async decide(
    kind: DecisionKind,
    judgement: Judgement,
    {
      audit,
      ...decision
    }: Omit<DecisionInput, 'kind' | 'confidence' | 'reason' | 'reviewRunId'> & {
      audit: AuditDetails;
    },
  ): Promise<void> {
    if (this.scope.source === 'review') {
      const { confidence, reason } = judgement;
      if (confidence === undefined) throw new Error('A decision needs a confidence.');
      await this.repositories.decisions.create({
        ...decision,
        kind,
        confidence,
        reason,
        reviewRunId: this.scope.runId,
      });
    }
    await this.audit(decision.summary, audit);
  }

  private async audit(
    summary: string,
    { action = 'update', ...details }: AuditDetails,
  ): Promise<void> {
    await this.repositories.audit.record({ actor: 'assistant', action, summary, ...details });
  }

  private async settle(
    ids: string[],
    replaced: 'category' | 'everything',
    judgement: Judgement,
  ): Promise<void> {
    await this.repositories.decisions.supersede(ids, replaced, this.resolution(judgement));
  }

  private isDismissed(id: string, otherId: string): Promise<boolean> {
    return this.repositories.transactions.isDismissed(id, otherId);
  }

  private async transaction(id: string): Promise<Transaction> {
    const transaction = await this.repositories.transactions.get(id);
    if (!transaction) throw new Error(`No transaction with id ${id}`);
    return transaction;
  }

  private async writable(id: string): Promise<Transaction> {
    const transaction = await this.transaction(id);
    if (this.scope.source === 'review') {
      if (!this.scope.batch.has(id)) {
        throw new Error(`Transaction ${id} is not in this batch, so it cannot be changed.`);
      }
      // It leaves the queue early when the user deals with it first.
      if (!(await this.repositories.reviewQueue.has(id))) {
        throw new Error(`Transaction ${id} has already been settled. Leave it as it is.`);
      }
    }
    return transaction;
  }

  private async category(id: string): Promise<Category> {
    const category = await this.repositories.categories.get(id);
    if (!category) throw new Error(`No category with id ${id}`);
    return category;
  }

  private async rule(id: string): Promise<Rule> {
    const rule = await this.repositories.rules.get(id);
    if (!rule) throw new Error(`No rule with id ${id}`);
    return rule;
  }

  /** Guidance is what the user said, so only the user can have it changed. */
  private async writableRule(id: string): Promise<Rule> {
    const rule = await this.rule(id);
    if (this.scope.source === 'review' && !isAutomatic(rule)) {
      throw new Error('That is guidance from the user. Follow it, but leave it as it is.');
    }
    return rule;
  }

  private async checkRule(input: RuleInput): Promise<void> {
    const { pattern, categoryId, note, minAmountMinor, maxAmountMinor } = input;
    if (minAmountMinor !== null && maxAmountMinor !== null && minAmountMinor > maxAmountMinor) {
      throw new Error(
        'The smallest amount is larger than the largest one, so nothing would match.',
      );
    }
    if (input.accountId !== null && !(await this.repositories.accounts.get(input.accountId))) {
      throw new Error(`No account with id ${input.accountId}`);
    }
    if (pattern === null || categoryId === null) {
      if (pattern !== null || categoryId !== null) {
        throw new Error('A pattern needs a category to go with it, and the other way round.');
      }
      if (note === null)
        throw new Error('A rule without a pattern needs a note saying what to do.');
      return;
    }
    await this.category(categoryId);
    // Throws if the pattern is invalid, or too slow on what is already here.
    matching({ ...input, pattern }, await this.repositories.transactions.ruleSubjects());
  }

  private async checkName(name: string, except?: string): Promise<void> {
    const taken = (await this.repositories.categories.list()).find(
      (category) => category.name.toLowerCase() === name.toLowerCase() && category.id !== except,
    );
    if (taken) throw new Error(`There is already a category called ${taken.name} (${taken.id}).`);
  }
}

export interface RuleOutcome {
  rule: Rule;
  /** Transactions in the batch that the change gave another category. */
  changed: string[];
}

interface AuditDetails {
  entity: AuditEntity;
  entityId: string;
  action?: 'create' | 'update' | 'delete';
  changes?: AuditChange[];
}

/** Names every category on a row, or null when it has none. */
export function describeCategories({ splits, transfer }: Transaction): string | null {
  if (transfer) return 'transfer';
  if (splits.length < 2) return splits[0]?.categoryName ?? null;
  return splits.map((split) => split.categoryName ?? 'uncategorized').join(' + ');
}

function stateOf({ splits, rule }: Transaction): CategoryState {
  return {
    splits: splits.map(({ categoryId, amountMinor }) => ({ categoryId, amountMinor })),
    ruleId: rule?.id ?? null,
  };
}

function none(row: RuleSubject): CategoryState {
  return { splits: [{ categoryId: null, amountMinor: row.amountMinor }], ruleId: null };
}

function toEffect(
  row: RuleSubject,
  afterCategoryId: string | null,
  to: string | null,
): DecisionEffect {
  return {
    id: row.id,
    before: {
      splits: [{ categoryId: row.categoryId, amountMinor: row.amountMinor }],
      ruleId: row.ruleId,
    },
    afterCategoryId,
    from: row.categoryName,
    to,
  };
}

function accountLabel({ accountBank, accountName }: Transaction): string {
  return `${accountBank} — ${accountName}`;
}

function countOf(transactions: number): string {
  return `${String(transactions)} ${transactions === 1 ? 'transaction' : 'transactions'}`;
}
