import type { FastifyInstance } from 'fastify';

import { accountRoutes } from './accounts.js';
import { assistantRoutes } from './assistant.js';
import { auditRoutes } from './audit.js';
import { budgetRoutes } from './budgets.js';
import { categoryRoutes } from './categories.js';
import { chatRoutes } from './chat.js';
import { connectionRoutes } from './connections.js';
import { healthRoutes } from './health.js';
import { importRoutes } from './imports.js';
import { reviewRoutes } from './review.js';
import { subscriptionRoutes } from './subscriptions.js';
import { transactionRoutes } from './transactions.js';

/** Mounts every API route. Registered under the `/api` prefix. */
export async function registerRoutes(app: FastifyInstance): Promise<void> {
  await app.register(healthRoutes);
  await app.register(assistantRoutes);
  await app.register(chatRoutes);
  await app.register(accountRoutes);
  await app.register(categoryRoutes);
  await app.register(transactionRoutes);
  await app.register(budgetRoutes);
  await app.register(subscriptionRoutes);
  await app.register(reviewRoutes);
  await app.register(auditRoutes);
  await app.register(importRoutes);
  await app.register(connectionRoutes);
}
