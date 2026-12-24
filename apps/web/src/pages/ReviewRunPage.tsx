import type { ReviewEntry } from '@finai/shared';
import { useQuery } from '@tanstack/react-query';
import { Link, useParams } from 'react-router-dom';

import { getReviewRun } from '../api/review.js';
import { PageHeader } from '../components/Shell.js';
import { LoadingLine } from '../components/Spinner.js';
import { formatDateTime } from '../lib/money.js';
import { dateRange, duration, RunResult } from './ReviewRunsPage.js';

const RUNNING_INTERVAL_MS = 3_000;

/** One review in full: what the assistant was sent, thought, looked up and changed. */
export function ReviewRunPage() {
  const { id = '' } = useParams();
  const run = useQuery({
    queryKey: ['review-runs', id],
    queryFn: () => getReviewRun(id),
    refetchInterval: (query) =>
      query.state.data?.status === 'running' ? RUNNING_INTERVAL_MS : false,
  });

  const isSearch = run.data?.kind === 'subscriptions';

  return (
    <>
      <PageHeader
        title={isSearch ? 'Subscription search' : 'Import review'}
        {...(run.data
          ? {
              description: `${String(run.data.transactionCount)} transactions from ${dateRange(run.data)}, ${isSearch ? 'searched' : 'reviewed'} ${formatDateTime(run.data.startedAt)}.`,
            }
          : {})}
        actions={
          <Link className="button button--ghost" to="/audit/reviews">
            all reviews
          </Link>
        }
      />

      {run.isError && <p className="error">{run.error.message}</p>}
      {run.isPending && <LoadingLine>Loading the conversation…</LoadingLine>}

      {run.data && (
        <>
          <div className="stat-grid">
            <Stat label="result">
              <RunResult run={run.data} />
            </Stat>
            <Stat label="decisions">{run.data.decisionCount}</Stat>
            <Stat label="took">{duration(run.data)}</Stat>
            <Stat
              label="tokens"
              hint={`${run.data.cachedInputTokens.toLocaleString()} of the input cached`}
            >
              {run.data.inputTokens.toLocaleString()} in, {run.data.outputTokens.toLocaleString()}{' '}
              out
            </Stat>
            <Stat label="model">{run.data.model}</Stat>
          </div>

          <div className="transcript">
            {run.data.transcript.map((entry, index) => (
              // Entries are only ever added at the end.
              <Entry key={index} entry={entry} isInstructions={index === 0} />
            ))}
            {run.data.status === 'running' && <LoadingLine>Still working…</LoadingLine>}
          </div>
        </>
      )}
    </>
  );
}

function Stat({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: React.ReactNode;
}) {
  return (
    <div className="stat">
      <span className="label">{label}</span>
      <span>{children}</span>
      {hint !== undefined && <span className="stat__hint">{hint}</span>}
    </div>
  );
}

function Entry({ entry, isInstructions }: { entry: ReviewEntry; isInstructions: boolean }) {
  if (entry.type === 'tool') {
    return (
      <details className="entry">
        <summary>
          <span className={`label entry__kind entry__kind--${entry.failed ? 'failed' : 'tool'}`}>
            {entry.failed ? 'failed' : 'tool'}
          </span>
          <span className="mono">{entry.name}</span>
          <span className="dim entry__preview">{entry.failed ? entry.output : entry.input}</span>
        </summary>
        <div className="entry__body">
          <span className="label">asked for</span>
          <pre className="mono entry__text">{pretty(entry.input)}</pre>
          <span className="label">{entry.failed ? 'error' : 'got back'}</span>
          <pre className="mono entry__text">{pretty(entry.output)}</pre>
        </div>
      </details>
    );
  }

  // What it said and thought is the interesting part, so it starts open; what it
  // was sent is long and mostly the same every time.
  const isPrompt = entry.type === 'prompt';
  const kind = isInstructions ? 'instructions' : isPrompt ? 'sent' : KINDS[entry.type];
  return (
    <details className="entry" open={!isPrompt}>
      <summary>
        <span className="label entry__kind">{kind}</span>
        <span className="dim entry__preview entry__preview--repeated">{entry.text}</span>
      </summary>
      <div className="entry__body">
        <pre className={`entry__text ${isPrompt ? 'mono' : 'entry__text--prose'}`}>
          {entry.text}
        </pre>
      </div>
    </details>
  );
}

const KINDS = { reasoning: 'thinking', text: 'said' };

/** Indents JSON; leaves anything else, such as an error message, alone. */
function pretty(value: string): string {
  try {
    return JSON.stringify(JSON.parse(value), null, 2);
  } catch {
    return value;
  }
}
