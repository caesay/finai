import type {
  ApproveDecisionsRequest,
  Decision,
  DecisionPage,
  DecisionStatus,
  Page,
  ReviewRun,
  ReviewRunSummary,
  ReviewStatus,
  Rule,
} from '@finai/shared';

import { apiFetch } from './client.js';

export const getReviewStatus = (): Promise<ReviewStatus> => apiFetch<ReviewStatus>('/review');

export const startReview = (): Promise<ReviewStatus> =>
  apiFetch<ReviewStatus>('/review', { method: 'POST' });

export const listReviewRuns = (page: number): Promise<Page<ReviewRunSummary>> =>
  apiFetch<Page<ReviewRunSummary>>(`/review/runs?page=${String(page)}`);

export const getReviewRun = (id: string): Promise<ReviewRun> =>
  apiFetch<ReviewRun>(`/review/runs/${id}`);

export const listDecisions = (query: {
  status: DecisionStatus;
  page: number;
  pageSize: number;
}): Promise<DecisionPage> =>
  apiFetch<DecisionPage>(
    `/decisions?status=${query.status}&page=${String(query.page)}&pageSize=${String(query.pageSize)}`,
  );

export const approveDecisions = (which: ApproveDecisionsRequest): Promise<{ approved: number }> =>
  apiFetch<{ approved: number }>('/decisions/approve', {
    method: 'POST',
    body: JSON.stringify(which),
  });

export const undoDecision = (id: string): Promise<Decision> =>
  apiFetch<Decision>(`/decisions/${id}/undo`, { method: 'POST' });

export const listRules = (): Promise<Rule[]> => apiFetch<Rule[]>('/rules');

export const deleteRule = (id: string): Promise<void> =>
  apiFetch<void>(`/rules/${id}`, { method: 'DELETE' });
