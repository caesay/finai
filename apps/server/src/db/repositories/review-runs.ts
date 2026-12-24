import { randomUUID } from 'node:crypto';

import type { Page, ReviewEntry, ReviewRun, ReviewRunSummary } from '@finai/shared';
import { count, desc, eq, sql } from 'drizzle-orm';

import type { Db } from '../client.js';
import { reviewRuns } from '../schema.js';

const PAGE_SIZE = 50;

export type RunProgress = Partial<
  Pick<
    ReviewRunSummary,
    'status' | 'unresolved' | 'inputTokens' | 'cachedInputTokens' | 'outputTokens' | 'error'
  >
> & { transcript?: ReviewEntry[] };

/** What the assistant was asked, said and did each time it reviewed an import. */
export class ReviewRunRepository {
  constructor(private readonly db: Db) {}

  async start(
    input: Pick<ReviewRunSummary, 'kind' | 'model' | 'transactionCount' | 'from' | 'to'>,
  ): Promise<string> {
    const id = randomUUID();
    await this.db.insert(reviewRuns).values({
      ...input,
      id,
      startedAt: new Date().toISOString(),
      status: 'running',
    });
    return id;
  }

  /** Called after every step, so that a run cut short still shows how far it got. */
  async save(id: string, { transcript, ...progress }: RunProgress): Promise<void> {
    const isOver = progress.status !== undefined && progress.status !== 'running';
    await this.db
      .update(reviewRuns)
      .set({
        ...progress,
        ...(transcript ? { transcriptJson: JSON.stringify(transcript) } : {}),
        ...(isOver ? { finishedAt: new Date().toISOString() } : {}),
      })
      .where(eq(reviewRuns.id, id));
  }

  /** A run still marked as running when the server starts did not survive the last one. */
  async closeInterrupted(): Promise<void> {
    await this.db
      .update(reviewRuns)
      .set({
        status: 'failed',
        error: 'The server stopped during this review.',
        finishedAt: new Date().toISOString(),
      })
      .where(eq(reviewRuns.status, 'running'));
  }

  async list(page = 1): Promise<Page<ReviewRunSummary>> {
    const [rows, [totalRow]] = await Promise.all([
      this.db
        .select(summary)
        .from(reviewRuns)
        .orderBy(desc(reviewRuns.startedAt), desc(sql`review_runs.rowid`))
        .limit(PAGE_SIZE)
        .offset((page - 1) * PAGE_SIZE),
      this.db.select({ value: count() }).from(reviewRuns),
    ]);
    const total = totalRow?.value ?? 0;
    return {
      items: rows.map(toSummary),
      page,
      pageSize: PAGE_SIZE,
      total,
      totalPages: Math.max(1, Math.ceil(total / PAGE_SIZE)),
    };
  }

  async get(id: string): Promise<ReviewRun | null> {
    const [row] = await this.db
      .select({ ...summary, transcriptJson: reviewRuns.transcriptJson })
      .from(reviewRuns)
      .where(eq(reviewRuns.id, id));
    if (!row) return null;

    const { transcriptJson, ...rest } = row;
    return { ...toSummary(rest), transcript: JSON.parse(transcriptJson) as ReviewEntry[] };
  }
}

/** Everything but the transcript, which can be long. */
const summary = {
  id: reviewRuns.id,
  kind: reviewRuns.kind,
  startedAt: reviewRuns.startedAt,
  finishedAt: reviewRuns.finishedAt,
  status: reviewRuns.status,
  model: reviewRuns.model,
  transactionCount: reviewRuns.transactionCount,
  from: reviewRuns.from,
  to: reviewRuns.to,
  decisionCount: sql<number>`(
    select count(*) from decisions where decisions.review_run_id = "review_runs"."id"
  )`,
  unresolved: reviewRuns.unresolved,
  inputTokens: reviewRuns.inputTokens,
  cachedInputTokens: reviewRuns.cachedInputTokens,
  outputTokens: reviewRuns.outputTokens,
  error: reviewRuns.error,
};

function toSummary(
  row: Omit<ReviewRunSummary, 'status' | 'kind'> & { status: string; kind: string },
): ReviewRunSummary {
  return {
    ...row,
    kind: row.kind === 'subscriptions' ? 'subscriptions' : 'import',
    status: row.status === 'running' || row.status === 'failed' ? row.status : 'done',
  };
}
