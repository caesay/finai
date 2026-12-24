import type { ReviewRunSummary } from '@finai/shared';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Link } from 'react-router-dom';

import { listReviewRuns } from '../api/review.js';
import { PageHeader } from '../components/Shell.js';
import { LoadingLine } from '../components/Spinner.js';
import { formatDate, formatDateTime } from '../lib/money.js';
import { AuditTabs } from './AuditPage.js';

/** Every batch of imported transactions the assistant has reviewed by itself. */
export function ReviewRunsPage() {
  const [page, setPage] = useState(1);
  const runs = useQuery({
    queryKey: ['review-runs', { page }],
    queryFn: () => listReviewRuns(page),
  });
  const totalPages = runs.data?.totalPages ?? 1;

  return (
    <>
      <PageHeader
        title="Audit"
        description="Each time the assistant reviewed an import or looked for subscriptions, with the whole conversation."
      />
      <AuditTabs />

      {runs.isError && <p className="error">{runs.error.message}</p>}

      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th>Started</th>
              <th>Transactions</th>
              <th className="th--number">Decisions</th>
              <th className="th--number">Took</th>
              <th className="th--number">Tokens</th>
              <th>Result</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {runs.data?.items.map((run) => (
              <tr key={run.id}>
                <td className="mono nowrap">{formatDateTime(run.startedAt)}</td>
                <td>
                  {run.kind === 'subscriptions' && (
                    <span className="chip chip--ai">subscription search</span>
                  )}{' '}
                  {run.transactionCount} <span className="dim">from {dateRange(run)}</span>
                </td>
                <td className="mono td--number">{run.decisionCount}</td>
                <td className="mono td--number">{duration(run)}</td>
                <td className="mono td--number">
                  {(run.inputTokens + run.outputTokens).toLocaleString()}
                </td>
                <td>
                  <RunResult run={run} />
                </td>
                <td className="td--number">
                  <Link className="button button--ghost" to={`/audit/reviews/${run.id}`}>
                    transcript
                  </Link>
                </td>
              </tr>
            ))}

            {runs.isPending && (
              <tr>
                <td colSpan={7} className="table__empty">
                  <LoadingLine>Loading reviews…</LoadingLine>
                </td>
              </tr>
            )}
            {runs.data?.items.length === 0 && (
              <tr>
                <td colSpan={7} className="dim table__empty">
                  No reviews yet. One starts by itself after an import or a sync.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      <div className="table-footer">
        <span className="label">{runs.data?.total ?? 0} reviews</span>
        <div className="pager">
          <span className="label">
            page {page} of {totalPages}
          </span>
          <button
            type="button"
            className="button button--ghost"
            disabled={page <= 1}
            onClick={() => setPage(page - 1)}
          >
            prev
          </button>
          <button
            type="button"
            className="button button--ghost"
            disabled={page >= totalPages}
            onClick={() => setPage(page + 1)}
          >
            next
          </button>
        </div>
      </div>
    </>
  );
}

export function RunResult({ run }: { run: ReviewRunSummary }) {
  const { status, unresolved, error } = run;
  const [dot, text] =
    status === 'running'
      ? ['pending', 'in progress']
      : status === 'failed'
        ? ['error', error ?? 'failed']
        : unresolved > 0
          ? ['error', `${String(unresolved)} left uncategorized`]
          : ['ok', 'done'];

  return (
    <span className="status">
      <span className={`status__dot status__dot--${dot}`} />
      <span>{text}</span>
    </span>
  );
}

export function dateRange({ from, to }: { from: string; to: string }): string {
  return from === to ? formatDate(from) : `${formatDate(from)} to ${formatDate(to)}`;
}

export function duration({ startedAt, finishedAt }: ReviewRunSummary): string {
  if (finishedAt === null) return '—';
  const seconds = Math.round((Date.parse(finishedAt) - Date.parse(startedAt)) / 1000);
  return seconds < 60
    ? `${String(seconds)}s`
    : `${String(Math.floor(seconds / 60))}m ${String(seconds % 60)}s`;
}
