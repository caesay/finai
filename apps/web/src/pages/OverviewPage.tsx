import type { AssistantStatusResponse } from '@finai/shared';
import { useQuery } from '@tanstack/react-query';

import { apiFetch } from '../api/client.js';
import { listAccounts, listTransactions } from '../api/finance.js';
import { PageHeader } from '../components/Shell.js';
import { formatMoney } from '../lib/money.js';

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

  const currency = accounts.data?.[0]?.currency ?? 'GBP';
  const totalMinor = (accounts.data ?? []).reduce((sum, account) => sum + account.balanceMinor, 0);
  const mixedCurrencies =
    new Set((accounts.data ?? []).map((account) => account.currency)).size > 1;

  return (
    <>
      <PageHeader title="Overview" description="Balances, and what still needs attention." />

      <div className="stat-grid">
        <Stat
          label="net balance"
          value={accounts.data ? formatMoney(totalMinor, currency) : '—'}
          hint={mixedCurrencies ? 'mixed currencies, summed naively' : undefined}
        />
        <Stat label="accounts" value={accounts.data ? String(accounts.data.length) : '—'} />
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
