import { and, asc, count, eq, inArray, isNotNull } from 'drizzle-orm';

import type { Db } from '../client.js';
import { postings, reviewQueue } from '../schema.js';

/**
 * Transactions waiting for the assistant. `TransactionRepository.create` adds to
 * it; a row leaves once it has been reviewed, or once you have dealt with it
 * yourself.
 */
export class ReviewQueueRepository {
  constructor(private readonly db: Db) {}

  async count(): Promise<number> {
    const [row] = await this.db
      .select({ value: count() })
      .from(reviewQueue)
      .innerJoin(postings, isWaiting);
    return row?.value ?? 0;
  }

  /** Oldest first. */
  async list(limit = Number.MAX_SAFE_INTEGER): Promise<{ id: string; postedAt: string }[]> {
    const rows = await this.db
      .select({ id: postings.id, postedAt: postings.postedAt })
      .from(reviewQueue)
      .innerJoin(postings, isWaiting)
      .orderBy(asc(postings.postedAt), asc(postings.id))
      .limit(limit);
    return rows.map((row) => ({ id: row.id, postedAt: row.postedAt ?? '' }));
  }

  async has(id: string): Promise<boolean> {
    const rows = await this.db.select().from(reviewQueue).where(eq(reviewQueue.postingId, id));
    return rows.length > 0;
  }

  async remove(ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    await this.db.delete(reviewQueue).where(inArray(reviewQueue.postingId, ids));
  }
}

/** Deleting an account can leave a posting behind that is no longer a statement line. */
const isWaiting = and(eq(postings.id, reviewQueue.postingId), isNotNull(postings.accountId));
