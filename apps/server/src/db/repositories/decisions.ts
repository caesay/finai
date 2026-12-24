import { randomUUID } from 'node:crypto';

import type {
  Decision,
  DecisionKind,
  DecisionPage,
  DecisionQuery,
  DecisionStatus,
  DecisionTransaction,
  RuleInput,
} from '@finai/shared';
import { and, asc, count, desc, eq, gte, inArray, lte, sql, type SQL } from 'drizzle-orm';

import type { Db } from '../client.js';
import { accounts, decisions, decisionTransactions, postings } from '../schema.js';
import { toRuleInput } from './rules.js';
import type { CategoryState } from './transactions.js';

const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 200;

/** Kinds that are about particular transactions rather than about a rule. */
const TRANSACTION_KINDS: DecisionKind[] = ['categorize', 'pair_transfer', 'keep_separate'];

/** What a decision did to one transaction. */
export interface DecisionEffect {
  id: string;
  before: CategoryState;
  afterCategoryId: string | null;
  /** Both in words, for showing. null is uncategorized. */
  from: string | null;
  to: string | null;
}

export interface DecisionInput {
  kind: DecisionKind;
  confidence: number;
  summary: string;
  reason: string;
  ruleId?: string | null;
  categoryId?: string | null;
  ruleBefore?: RuleInput | null;
  ruleAfter?: RuleInput | null;
  effects: DecisionEffect[];
  reviewRunId: string;
}

/** A decision with everything undoing it needs. */
export interface DecisionRecord {
  id: string;
  createdAt: string;
  kind: DecisionKind;
  status: DecisionStatus;
  summary: string;
  ruleId: string | null;
  categoryId: string | null;
  ruleBefore: RuleInput | null;
  ruleAfter: RuleInput | null;
  effects: DecisionEffect[];
}

/** Who replaced a decision, and why if the user explained. */
export interface Resolution {
  by: 'user' | 'assistant';
  note?: string;
}

export class DecisionRepository {
  constructor(private readonly db: Db) {}

  async create(input: DecisionInput): Promise<string> {
    const id = randomUUID();
    const now = new Date().toISOString();

    this.db.transaction((tx) => {
      tx.insert(decisions)
        .values({
          id,
          createdAt: now,
          kind: input.kind,
          confidence: input.confidence,
          summary: input.summary,
          reason: input.reason,
          status: 'open',
          reviewRunId: input.reviewRunId,
          ruleId: input.ruleId ?? null,
          categoryId: input.categoryId ?? null,
          ruleBeforeJson: input.ruleBefore ? JSON.stringify(input.ruleBefore) : null,
          ruleAfterJson: input.ruleAfter ? JSON.stringify(input.ruleAfter) : null,
        })
        .run();

      for (const effect of input.effects) {
        tx.insert(decisionTransactions)
          .values({
            decisionId: id,
            postingId: effect.id,
            beforeJson: JSON.stringify(effect.before),
            afterCategoryId: effect.afterCategoryId,
            fromLabel: effect.from,
            toLabel: effect.to,
          })
          .run();
      }
    });

    return id;
  }

  /** `sampleSize` caps the transactions attached to each decision. */
  async list(query: DecisionQuery = {}, sampleSize = 20): Promise<DecisionPage> {
    const page = Math.max(1, query.page ?? 1);
    const pageSize = Math.min(MAX_PAGE_SIZE, Math.max(1, query.pageSize ?? DEFAULT_PAGE_SIZE));

    const clauses: SQL[] = [];
    if (query.status) clauses.push(eq(decisions.status, query.status));
    if (query.ruleId) clauses.push(eq(decisions.ruleId, query.ruleId));
    if (query.transactionId) clauses.push(this.touching([query.transactionId]));
    const where = and(...clauses);

    const [rows, [totalRow]] = await Promise.all([
      this.db
        .select()
        .from(decisions)
        .where(where)
        .orderBy(
          ...(query.status === 'open' ? [asc(decisions.confidence)] : []),
          desc(decisions.createdAt),
          desc(sql`decisions.rowid`),
        )
        .limit(pageSize)
        .offset((page - 1) * pageSize),
      this.db.select({ value: count() }).from(decisions).where(where),
    ]);

    const total = totalRow?.value ?? 0;
    return {
      items: await this.hydrate(rows, sampleSize),
      page,
      pageSize,
      total,
      totalPages: Math.max(1, Math.ceil(total / pageSize)),
    };
  }

  async get(id: string, sampleSize = 20): Promise<Decision | null> {
    const rows = await this.db.select().from(decisions).where(eq(decisions.id, id));
    const [decision] = await this.hydrate(rows, sampleSize);
    return decision ?? null;
  }

  async record(id: string): Promise<DecisionRecord | null> {
    const [row] = await this.db.select().from(decisions).where(eq(decisions.id, id));
    if (!row) return null;

    const effects = await this.db
      .select()
      .from(decisionTransactions)
      .where(eq(decisionTransactions.decisionId, id));

    return {
      id: row.id,
      createdAt: row.createdAt,
      kind: row.kind as DecisionKind,
      status: row.status as DecisionStatus,
      summary: row.summary,
      ruleId: row.ruleId,
      categoryId: row.categoryId,
      ruleBefore: parseRule(row.ruleBeforeJson),
      ruleAfter: parseRule(row.ruleAfterJson),
      effects: effects.map(toEffect),
    };
  }

  /** How each transaction stood before any decision about this rule touched it. */
  async beforeRule(ruleId: string): Promise<Map<string, CategoryState>> {
    const rows = await this.db
      .select({
        postingId: decisionTransactions.postingId,
        beforeJson: decisionTransactions.beforeJson,
      })
      .from(decisionTransactions)
      .innerJoin(decisions, eq(decisions.id, decisionTransactions.decisionId))
      .where(eq(decisions.ruleId, ruleId))
      .orderBy(desc(decisions.createdAt), desc(sql`decisions.rowid`));

    // The oldest comes last and so is the one that stays.
    return new Map(rows.map((row) => [row.postingId, JSON.parse(row.beforeJson) as CategoryState]));
  }

  /** The open decision that gave a transaction the category it has now. */
  async openCategorization(postingId: string): Promise<DecisionRecord | null> {
    const [row] = await this.db
      .select({ id: decisions.id })
      .from(decisions)
      .where(
        and(
          eq(decisions.status, 'open'),
          eq(decisions.kind, 'categorize'),
          this.touching([postingId]),
        ),
      );
    return row ? this.record(row.id) : null;
  }

  /** How sure the assistant was of categories the user has not confirmed yet. */
  async unconfirmed(postingIds: string[]): Promise<Map<string, number>> {
    if (postingIds.length === 0) return new Map();
    const rows = await this.db
      .select({ postingId: decisionTransactions.postingId, confidence: decisions.confidence })
      .from(decisions)
      .innerJoin(decisionTransactions, eq(decisionTransactions.decisionId, decisions.id))
      .where(
        and(
          eq(decisions.status, 'open'),
          eq(decisions.kind, 'categorize'),
          inArray(decisionTransactions.postingId, postingIds),
        ),
      );
    return new Map(rows.map((row) => [row.postingId, row.confidence]));
  }

  async countOpen(): Promise<number> {
    const [row] = await this.db
      .select({ value: count() })
      .from(decisions)
      .where(eq(decisions.status, 'open'));
    return row?.value ?? 0;
  }

  async approve(which: SQL): Promise<number> {
    const result = await this.db
      .update(decisions)
      .set({ status: 'approved', ...resolved({ by: 'user' }) })
      .where(and(eq(decisions.status, 'open'), which));
    return result.changes;
  }

  approveIds(ids: string[]): Promise<number> {
    return this.approve(inArray(decisions.id, ids));
  }

  approveConfident(minConfidence: number, createdBefore: string): Promise<number> {
    return this.approve(
      and(gte(decisions.confidence, minConfidence), lte(decisions.createdAt, createdBefore)) as SQL,
    );
  }

  async markUndone(id: string): Promise<void> {
    await this.db
      .update(decisions)
      .set({ status: 'undone', ...resolved({ by: 'user' }) })
      .where(eq(decisions.id, id));
  }

  /**
   * Closes decisions about these transactions, because something newer replaced
   * them. A new category says nothing about whether two rows were
   * rightly kept apart, so that only closes earlier choices of category.
   */
  async supersede(
    postingIds: string[],
    replaced: 'category' | 'everything',
    resolution: Resolution,
  ): Promise<void> {
    if (postingIds.length === 0) return;
    const kinds = replaced === 'category' ? (['categorize'] as const) : TRANSACTION_KINDS;
    await this.replace(
      and(standing, inArray(decisions.kind, kinds), this.touching(postingIds)),
      resolution,
    );
  }

  async supersedeRule(ruleId: string, resolution: Resolution): Promise<void> {
    await this.replace(and(standing, eq(decisions.ruleId, ruleId)), resolution);
  }

  /** Clears open decisions that no longer matter, without undoing anything. */
  async dismiss(ids: string[], note?: string): Promise<number> {
    return this.replace(and(eq(decisions.status, 'open'), inArray(decisions.id, ids)), {
      by: 'user',
      ...(note === undefined ? {} : { note }),
    });
  }

  /** Closes open decisions whose rule, category or transactions have been deleted. */
  async closeOrphans(): Promise<void> {
    await this.replace(
      sql`${decisions.status} = 'open' and (
        (${decisions.kind} in ('create_rule', 'update_rule')
          and not exists (select 1 from rules where rules.id = ${decisions.ruleId}))
        or (${decisions.kind} in ('categorize', 'create_category')
          and ${decisions.categoryId} is not null
          and not exists (select 1 from categories where categories.id = ${decisions.categoryId}))
        or (${inArray(decisions.kind, TRANSACTION_KINDS)} and not exists (
          select 1 from decision_transactions touched
          inner join postings line on line.id = touched.posting_id and line.account_id is not null
          where touched.decision_id = ${decisions.id}))
      )`,
      { by: 'user' },
    );
  }

  /** What the user has undone or replaced lately, newest first. */
  async corrections(limit: number): Promise<Decision[]> {
    const rows = await this.db
      .select()
      .from(decisions)
      .where(
        and(eq(decisions.resolvedBy, 'user'), inArray(decisions.status, ['undone', 'superseded'])),
      )
      .orderBy(desc(decisions.resolvedAt))
      .limit(limit);
    return this.hydrate(rows, 1);
  }

  private async replace(which: SQL | undefined, resolution: Resolution): Promise<number> {
    const result = await this.db
      .update(decisions)
      .set({ status: 'superseded', ...resolved(resolution) })
      .where(which);
    return result.changes;
  }

  private touching(postingIds: string[]): SQL {
    return inArray(
      decisions.id,
      this.db
        .select({ id: decisionTransactions.decisionId })
        .from(decisionTransactions)
        .where(inArray(decisionTransactions.postingId, postingIds)),
    );
  }

  private async hydrate(
    rows: (typeof decisions.$inferSelect)[],
    sampleSize: number,
  ): Promise<Decision[]> {
    return Promise.all(
      rows.map(async (row) => {
        const touched = eq(decisionTransactions.decisionId, row.id);
        const [transactions, [totalRow]] = await Promise.all([
          this.db
            .select({
              id: postings.id,
              accountBank: accounts.bank,
              accountName: accounts.name,
              postedAt: sql<string>`${postings.postedAt}`,
              description: sql<string>`${postings.description}`,
              amountMinor: postings.amountMinor,
              currency: accounts.currency,
              from: decisionTransactions.fromLabel,
              to: decisionTransactions.toLabel,
            })
            .from(decisionTransactions)
            .innerJoin(postings, eq(postings.id, decisionTransactions.postingId))
            .innerJoin(accounts, eq(accounts.id, postings.accountId))
            .where(touched)
            .orderBy(desc(postings.postedAt), asc(postings.id))
            .limit(sampleSize),
          this.db.select({ value: count() }).from(decisionTransactions).where(touched),
        ]);
        return toDecision(row, transactions, totalRow?.value ?? 0);
      }),
    );
  }
}

/** Still in force. Correcting something you approved earlier counts as replacing it. */
const standing = inArray(decisions.status, ['open', 'approved']);

function resolved({ by, note }: Resolution) {
  return { resolvedAt: new Date().toISOString(), resolvedBy: by, note: note ?? null };
}

function parseRule(json: string | null): RuleInput | null {
  if (json === null) return null;
  // Decisions from before rules had amounts do not mention them.
  const rule = JSON.parse(json) as Omit<RuleInput, 'minAmountMinor' | 'maxAmountMinor'>;
  return toRuleInput({ minAmountMinor: null, maxAmountMinor: null, ...rule });
}

function toEffect(row: typeof decisionTransactions.$inferSelect): DecisionEffect {
  return {
    id: row.postingId,
    before: JSON.parse(row.beforeJson) as CategoryState,
    afterCategoryId: row.afterCategoryId,
    from: row.fromLabel,
    to: row.toLabel,
  };
}

function toDecision(
  row: typeof decisions.$inferSelect,
  transactions: DecisionTransaction[],
  transactionCount: number,
): Decision {
  const rule = parseRule(row.ruleAfterJson) ?? parseRule(row.ruleBeforeJson);
  return {
    id: row.id,
    createdAt: row.createdAt,
    kind: row.kind as DecisionKind,
    confidence: row.confidence,
    summary: row.summary,
    reason: row.reason,
    status: row.status as DecisionStatus,
    ruleId: row.ruleId,
    reviewRunId: row.reviewRunId,
    rule,
    transactions,
    transactionCount,
    resolvedAt: row.resolvedAt,
    note: row.note,
  };
}
