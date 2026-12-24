import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';

import { getReviewStatus } from '../api/review.js';

const RUNNING_INTERVAL_MS = 3_000;
const IDLE_INTERVAL_MS = 30_000;

/** How far the assistant is with newly imported transactions. */
export function useReviewStatus() {
  return useQuery({
    queryKey: ['review'],
    queryFn: getReviewStatus,
    refetchInterval: (query) =>
      query.state.data?.running ? RUNNING_INTERVAL_MS : IDLE_INTERVAL_MS,
  });
}

/** Reloads what a review changes as it goes. Mounted once, by the sidebar. */
export function useReviewRefresh(): void {
  const queryClient = useQueryClient();
  const { data } = useReviewStatus();
  const progress = data ? [data.running, data.pending, data.openDecisions].join() : null;

  useEffect(() => {
    if (progress === null) return;
    for (const key of [
      'decisions',
      'rules',
      'transactions',
      'categories',
      'budgets',
      'audit',
      'review-runs',
    ]) {
      void queryClient.invalidateQueries({ queryKey: [key] });
    }
  }, [progress, queryClient]);
}
