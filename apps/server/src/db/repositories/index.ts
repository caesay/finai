import type { Db } from '../client.js';
import { AccountRepository } from './accounts.js';
import { AuditRepository } from './audit.js';
import { BudgetRepository } from './budgets.js';
import { CategoryRepository } from './categories.js';
import { ConnectionRepository } from './connections.js';
import { DecisionRepository } from './decisions.js';
import { ExchangeRateRepository } from './exchange-rates.js';
import { ReviewQueueRepository } from './review-queue.js';
import { ReviewRunRepository } from './review-runs.js';
import { RuleRepository } from './rules.js';
import { SubscriptionRepository } from './subscriptions.js';
import { TransactionRepository } from './transactions.js';

/**
 * Every route reaches the database through one of these. Keeping SQL behind
 * repositories is what makes a future Postgres swap a change to db/ alone.
 */
export interface Repositories {
  accounts: AccountRepository;
  categories: CategoryRepository;
  transactions: TransactionRepository;
  budgets: BudgetRepository;
  audit: AuditRepository;
  connections: ConnectionRepository;
  rules: RuleRepository;
  decisions: DecisionRepository;
  reviewQueue: ReviewQueueRepository;
  reviewRuns: ReviewRunRepository;
  exchangeRates: ExchangeRateRepository;
  subscriptions: SubscriptionRepository;
}

export function createRepositories(db: Db): Repositories {
  return {
    accounts: new AccountRepository(db),
    categories: new CategoryRepository(db),
    transactions: new TransactionRepository(db),
    budgets: new BudgetRepository(db),
    audit: new AuditRepository(db),
    connections: new ConnectionRepository(db),
    rules: new RuleRepository(db),
    decisions: new DecisionRepository(db),
    reviewQueue: new ReviewQueueRepository(db),
    reviewRuns: new ReviewRunRepository(db),
    exchangeRates: new ExchangeRateRepository(db),
    subscriptions: new SubscriptionRepository(db),
  };
}
