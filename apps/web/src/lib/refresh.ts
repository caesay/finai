import type { QueryClient } from '@tanstack/react-query';

/**
 * Reloads everything on screen, for changes that can reach anywhere: whatever
 * the assistant did in a chat turn, or undoing a decision.
 *
 * Except the account review of a new connection. Asking for that costs a model
 * call, and a fresh answer would replace the plan being edited.
 */
export function refreshAll(queryClient: QueryClient): Promise<void> {
  return queryClient.invalidateQueries({
    predicate: (query) => query.queryKey[0] !== 'connection-review',
  });
}
