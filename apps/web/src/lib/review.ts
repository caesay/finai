import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';

import { getReviewStatus } from '../api/review.js';

const RUNNING_INTERVAL_MS = 3_000;
const IDLE_INTERVAL_MS = 30_000;

/** How far the assistant is with newly imported transactions, or with a search for subscriptions. */
export function useReviewStatus() {
  return useQuery({
    queryKey: ['review'],
    queryFn: getReviewStatus,
    refetchInterval: (query) =>
      query.state.data?.running || query.state.data?.scanning
        ? RUNNING_INTERVAL_MS
        : IDLE_INTERVAL_MS,
  });
}

/** Reloads what a review changes as it goes. Mounted once, by the sidebar. */
export function useReviewRefresh(): void {
  const queryClient = useQueryClient();
  const { data } = useReviewStatus();
  const progress = data
    ? [
        data.running,
        data.scanning,
        data.pending,
        data.openDecisions,
        data.suggestedSubscriptions,
      ].join()
    : null;

  useEffect(() => {
    if (progress === null) return;
    for (const key of [
      'decisions',
      'rules',
      'transactions',
      'categories',
      'budgets',
      'subscriptions',
      'audit',
      'review-runs',
    ]) {
      void queryClient.invalidateQueries({ queryKey: [key] });
    }
  }, [progress, queryClient]);
}
