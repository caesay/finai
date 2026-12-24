import type { BudgetAssignmentInput, BudgetMonth } from '@finai/shared';

import { apiFetch } from './client.js';

export function getBudgets(month: string, currency?: string): Promise<BudgetMonth> {
  const params = new URLSearchParams({ month });
  if (currency) params.set('currency', currency);
  return apiFetch<BudgetMonth>(`/budgets?${params.toString()}`);
}

/** Sets a category's budget, or stops it when the amount is null. */
export const assignBudget = (
  categoryId: string,
  input: BudgetAssignmentInput,
): Promise<BudgetMonth> =>
  apiFetch<BudgetMonth>(`/budgets/${categoryId}`, { method: 'PUT', body: JSON.stringify(input) });
