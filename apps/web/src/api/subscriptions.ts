import type {
  ReviewStatus,
  Subscription,
  SubscriptionInput,
  SubscriptionPreview,
  SubscriptionPreviewRequest,
  SubscriptionStatus,
} from '@finai/shared';

import { apiFetch } from './client.js';

/** Everything but the suggestions that were turned down. */
export const listSubscriptions = (): Promise<Subscription[]> =>
  apiFetch<Subscription[]>('/subscriptions');

export const getSubscription = (id: string): Promise<Subscription> =>
  apiFetch<Subscription>(`/subscriptions/${id}`);

export const createSubscription = (input: SubscriptionInput): Promise<Subscription> =>
  apiFetch<Subscription>('/subscriptions', { method: 'POST', body: JSON.stringify(input) });

export const updateSubscription = (
  id: string,
  input: Partial<SubscriptionInput>,
): Promise<Subscription> =>
  apiFetch<Subscription>(`/subscriptions/${id}`, { method: 'PATCH', body: JSON.stringify(input) });

export const setSubscriptionStatus = (
  id: string,
  status: Exclude<SubscriptionStatus, 'suggested'>,
): Promise<Subscription> =>
  apiFetch<Subscription>(`/subscriptions/${id}/status`, {
    method: 'POST',
    body: JSON.stringify({ status }),
  });

export const deleteSubscription = (id: string): Promise<void> =>
  apiFetch<void>(`/subscriptions/${id}`, { method: 'DELETE' });

export const previewSubscription = (
  request: SubscriptionPreviewRequest,
): Promise<SubscriptionPreview> =>
  apiFetch<SubscriptionPreview>('/subscriptions/preview', {
    method: 'POST',
    body: JSON.stringify(request),
  });

export const linkTransaction = (id: string, transactionId: string): Promise<void> =>
  apiFetch<void>(`/subscriptions/${id}/transactions/${transactionId}`, { method: 'PUT' });

/** It stays unlinked, even though it still matches. */
export const unlinkTransaction = (id: string, transactionId: string): Promise<void> =>
  apiFetch<void>(`/subscriptions/${id}/transactions/${transactionId}`, { method: 'DELETE' });

/** Has the assistant look for subscriptions in everything there is. */
export const scanForSubscriptions = (): Promise<ReviewStatus> =>
  apiFetch<ReviewStatus>('/subscriptions/scan', { method: 'POST' });
