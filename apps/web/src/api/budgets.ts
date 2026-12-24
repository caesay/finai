import type { BudgetAssignmentInput, BudgetMonth } from '@finai/shared';

import { apiFetch } from './client.js';

export const getBudgets = (month: string): Promise<BudgetMonth> =>
  apiFetch<BudgetMonth>(`/budgets?month=${month}`);

/** Sets a category's budget, or stops it when the amount is null. */
export const assignBudget = (
  categoryId: string,
  input: BudgetAssignmentInput,
): Promise<BudgetMonth> =>
  apiFetch<BudgetMonth>(`/budgets/${categoryId}`, { method: 'PUT', body: JSON.stringify(input) });
