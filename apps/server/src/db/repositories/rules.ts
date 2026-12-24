import { randomUUID } from 'node:crypto';

import type { Rule, RuleInput } from '@finai/shared';
import { and, desc, eq, isNull, sql } from 'drizzle-orm';

import type { Db } from '../client.js';
import { accounts, categories, postings, rules } from '../schema.js';

export class RuleRepository {
  constructor(private readonly db: Db) {}

  /** Newest first, which is also the order they are tried in. */
  async list(): Promise<Rule[]> {
    return (await this.select().orderBy(desc(rules.createdAt), desc(sql`rules.rowid`))).map(toRule);
  }

  async get(id: string): Promise<Rule | null> {
    const [row] = await this.select().where(eq(rules.id, id));
    return row ? toRule(row) : null;
  }

  /** Takes an id and date when a deleted rule is being put back as it was. */
  async create(
    input: RuleInput,
    previous?: { id: string; createdAt: string | null },
  ): Promise<Rule> {
    const now = new Date().toISOString();
    const id = previous?.id ?? randomUUID();
    await this.db.insert(rules).values({
      ...columns(input),
      id,
      createdAt: previous?.createdAt ?? now,
      updatedAt: now,
    });
    return (await this.get(id)) as Rule;
  }

  async update(id: string, input: RuleInput): Promise<Rule | null> {
    await this.db
      .update(rules)
      .set({ ...columns(input), updatedAt: new Date().toISOString() })
      .where(eq(rules.id, id));
    return this.get(id);
  }

  /** Transactions keep the categories the rule gave them. */
  async delete(id: string): Promise<void> {
    await this.db.delete(rules).where(eq(rules.id, id));
  }

  /** The account postings whose category this rule chose. */
  async transactionIds(id: string): Promise<string[]> {
    const rows = await this.db.all<{ id: string }>(sql`
      select line.id as id from postings share
      inner join postings line
        on line.transaction_id = share.transaction_id and line.account_id is not null
      where share.rule_id = ${id}
    `);
    return rows.map((row) => row.id);
  }

  private select() {
    return this.db
      .select({
        id: rules.id,
        name: rules.name,
        pattern: rules.pattern,
        note: rules.note,
        direction: rules.direction,
        accountId: rules.accountId,
        accountName: sql<string | null>`${accounts.bank} || ' — ' || ${accounts.name}`,
        minAmountMinor: rules.minAmountMinor,
        maxAmountMinor: rules.maxAmountMinor,
        categoryId: rules.categoryId,
        categoryName: categories.name,
        categoryColor: categories.color,
        transactionCount: this.db.$count(
          postings,
          and(sql`${postings.ruleId} = ${sql.raw('"rules"."id"')}`, isNull(postings.accountId)),
        ),
        createdAt: rules.createdAt,
        updatedAt: rules.updatedAt,
      })
      .from(rules)
      .leftJoin(categories, eq(categories.id, rules.categoryId))
      .leftJoin(accounts, eq(accounts.id, rules.accountId))
      .$dynamic();
  }
}

/** A rule that categorizes by itself, as opposed to guidance for the assistant. */
export type AutomaticRule = Rule & { pattern: string; categoryId: string };

export function isAutomatic(rule: Rule): rule is AutomaticRule {
  return rule.pattern !== null && rule.categoryId !== null;
}

/** The part of a rule that can be written, without anything derived from it. */
export function toRuleInput(rule: RuleInput): RuleInput {
  return columns(rule);
}

function columns(rule: RuleInput): RuleInput {
  return {
    name: rule.name,
    pattern: rule.pattern,
    note: rule.note,
    direction: rule.direction,
    accountId: rule.accountId,
    minAmountMinor: rule.minAmountMinor,
    maxAmountMinor: rule.maxAmountMinor,
    categoryId: rule.categoryId,
  };
}

function toRule(row: Omit<Rule, 'direction'> & { direction: string | null }): Rule {
  return {
    ...row,
    direction: row.direction === 'in' || row.direction === 'out' ? row.direction : null,
  };
}
