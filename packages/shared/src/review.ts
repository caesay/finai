/**
 * What the assistant does to newly imported transactions, and how sure it was.
 *
 * Every change it makes on its own is a decision that has already taken effect.
 * Reviewing one means agreeing with it, undoing it, or telling the assistant in
 * the chat why it is wrong. What it changes in the chat is what you asked for,
 * so that is not a decision.
 */

import type { Page } from './finance.js';

/* ---------- rules ---------- */

/** Which way the money has to move for a rule to match. */
export type RuleDirection = 'in' | 'out';

export interface RuleInput {
  name: string;
  /**
   * A regular expression tested against the description and the notes, ignoring
   * case. null makes the rule guidance: it categorizes nothing by itself, and
   * the assistant follows its note when it reviews an import.
   */
  pattern: string | null;
  /** Why the rule is there, or what to do, for the assistant to read later. */
  note: string | null;
  /** null matches money going either way. */
  direction: RuleDirection | null;
  /** null matches every account. */
  accountId: string | null;
  /**
   * Inclusive limits on the size of the amount in HOME_CURRENCY, whichever way it went, so never
   * negative. The same figure in both is an exact amount; null is no limit.
   */
  minAmountMinor: number | null;
  maxAmountMinor: number | null;
  /** Set exactly when there is a pattern. */
  categoryId: string | null;
}

/**
 * With a pattern, categorizes transactions as they arrive, before the assistant
 * looks at them. When several match, the newest rule wins.
 */
export interface Rule extends RuleInput {
  id: string;
  accountName: string | null;
  categoryName: string | null;
  categoryColor: string | null;
  /** Transactions that have their category because of this rule. */
  transactionCount: number;
  createdAt: string;
  updatedAt: string;
}

/* ---------- decisions ---------- */

export type DecisionKind =
  | 'categorize'
  | 'pair_transfer'
  | 'keep_separate'
  | 'create_rule'
  | 'update_rule'
  | 'delete_rule'
  | 'create_category';

/**
 * 'superseded' means something later replaced it, such as you changing the
 * category yourself or in the chat, so there is nothing left to undo.
 */
export type DecisionStatus = 'open' | 'approved' | 'undone' | 'superseded';

export const DECISION_STATUSES: readonly DecisionStatus[] = [
  'open',
  'approved',
  'undone',
  'superseded',
];

/** A transaction a decision changed. */
export interface DecisionTransaction {
  id: string;
  accountBank: string;
  accountName: string;
  postedAt: string;
  description: string;
  amountMinor: number;
  currency: string;
  /** What it was before and after, in words. null is uncategorized. */
  from: string | null;
  to: string | null;
}

export interface Decision {
  id: string;
  createdAt: string;
  kind: DecisionKind;
  /** 0 to 100: how likely the assistant thought it was that you would agree. */
  confidence: number;
  summary: string;
  reason: string;
  status: DecisionStatus;
  ruleId: string | null;
  /** The review it was made in, which has the whole conversation. */
  reviewRunId: string | null;
  /** The rule as this decision left it, or as it was before being deleted. */
  rule: RuleInput | null;
  /** Only the first few; `transactionCount` is how many there are. */
  transactions: DecisionTransaction[];
  transactionCount: number;
  resolvedAt: string | null;
  /** What you told the assistant when it replaced this, if that is how it went. */
  note: string | null;
}

export interface DecisionQuery {
  page?: number;
  pageSize?: number;
  /** Open decisions come least confident first, the rest newest first. */
  status?: DecisionStatus;
  transactionId?: string;
  ruleId?: string;
}

export type DecisionPage = Page<Decision>;

/** Approves the listed decisions, or every open one that is confident enough. */
export type ApproveDecisionsRequest =
  | { ids: string[] }
  | {
      minConfidence: number;
      /** Leaves out decisions made since the page was loaded. */
      createdBefore: string;
    };

/* ---------- progress ---------- */

export interface ReviewStatus {
  /** False without an AI key. Rules still apply; the rest waits. */
  configured: boolean;
  running: boolean;
  /** Transactions still to be reviewed, including the batch in progress. */
  pending: number;
  batch: { from: string; to: string; count: number } | null;
  /** Why the last review stopped early. What it did not reach is still pending. */
  error: string | null;
  /** Transactions the last review could not settle on a category for. */
  unresolved: number;
  openDecisions: number;
  /** Looking through all of history for subscriptions, or about to. */
  scanning: boolean;
  suggestedSubscriptions: number;
}

/* ---------- runs ---------- */

/** 'failed' leaves its transactions waiting, to be reviewed again. */
export type ReviewRunStatus = 'running' | 'done' | 'failed';

/** An import being reviewed, or a search through history for subscriptions. */
export type ReviewRunKind = 'import' | 'subscriptions';

/** One piece of work the assistant did on its own, usually one batch of an import. */
export interface ReviewRunSummary {
  id: string;
  kind: ReviewRunKind;
  startedAt: string;
  finishedAt: string | null;
  status: ReviewRunStatus;
  model: string;
  transactionCount: number;
  /** Dates of the first and last transaction in the batch. */
  from: string;
  to: string;
  decisionCount: number;
  /** Transactions it could not settle. */
  unresolved: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  error: string | null;
}

/** One thing said or done, in the order it happened. */
export type ReviewEntry =
  /** What the assistant was sent: its instructions, the batch, and any reminders. */
  | { type: 'prompt'; text: string }
  | { type: 'reasoning'; text: string }
  | { type: 'text'; text: string }
  /** `input` and `output` are JSON, or an error message when it failed. */
  | { type: 'tool'; name: string; input: string; output: string; failed: boolean };

export interface ReviewRun extends ReviewRunSummary {
  transcript: ReviewEntry[];
}
