import type { AssistantStatusResponse } from '@finai/shared';
import { HOME_CURRENCY } from '@finai/shared';
import { useQuery } from '@tanstack/react-query';

import { apiFetch } from '../api/client.js';
import { listAccounts, listTransactions } from '../api/finance.js';
import { listSubscriptions } from '../api/subscriptions.js';
import { PageHeader } from '../components/Shell.js';
import { formatMoney } from '../lib/money.js';
import { sumOf } from '../lib/subscriptions.js';

/** Landing page: balances at a glance and what still needs a category. */
export function OverviewPage() {
  const accounts = useQuery({ queryKey: ['accounts'], queryFn: listAccounts });

  const uncategorized = useQuery({
    queryKey: ['transactions', { uncategorized: true, pageSize: 1 }],
    queryFn: () => listTransactions({ uncategorized: true, pageSize: 1 }),
  });

  const assistant = useQuery({
    queryKey: ['assistant-status'],
    queryFn: () => apiFetch<AssistantStatusResponse>('/assistant/status'),
  });

  const subscriptions = useQuery({ queryKey: ['subscriptions'], queryFn: listSubscriptions });
  const live = subscriptions.data?.filter((item) => item.status === 'live') ?? [];

  const totalMinor = (accounts.data ?? []).reduce(
    (sum, account) => sum + (account.homeBalanceMinor ?? 0),
    0,
  );
  const leftOut = (accounts.data ?? []).filter((account) => account.homeBalanceMinor === null);

  return (
    <>
      <PageHeader title="Overview" description="Balances, and what still needs attention." />

      <div className="stat-grid">
        <Stat
          label="net balance"
          value={accounts.data ? formatMoney(totalMinor, HOME_CURRENCY) : '—'}
          hint={
            leftOut.length > 0
              ? `without ${leftOut.map((account) => `${account.bank} ${account.name}`).join(', ')}: no exchange rate yet`
              : undefined
          }
        />
        <Stat label="accounts" value={accounts.data ? String(accounts.data.length) : '—'} />
        <Stat
          label="subscriptions a month"
          value={
            subscriptions.data ? formatMoney(sumOf(live, 'homeMonthlyMinor'), HOME_CURRENCY) : '—'
          }
          hint={subscriptions.data ? `${String(live.length)} live` : undefined}
        />
        <Stat
          label="uncategorized"
          value={uncategorized.data ? String(uncategorized.data.total) : '—'}
        />
        <Stat
          label="assistant"
          value={assistant.data ? (assistant.data.configured ? 'ready' : 'needs key') : '—'}
          hint={
            assistant.data &&
            (assistant.data.configured ? assistant.data.model : 'set AI_API_KEY on the server')
          }
        />
      </div>
    </>
  );
}

function Stat({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="stat">
      <span className="label">{label}</span>
      <span className="stat__value mono">{value}</span>
      {hint && <span className="stat__hint">{hint}</span>}
    </div>
  );
}
