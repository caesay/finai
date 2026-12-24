/** Enough to spot patterns in, few enough to give each one some attention. */
export const BATCH_SIZE = 100;

/**
 * The oldest transactions waiting, up to `limit` of them, cut back to a whole
 * number of days so that things which happened together are looked at together.
 * A single day with more than `limit` is the exception, and is split.
 *
 * Needs one row more than the limit to tell whether the last day is complete.
 */
export function takeBatch<Row extends { postedAt: string }>(waiting: Row[], limit: number): Row[] {
  const following = waiting[limit];
  if (!following) return waiting;

  const batch = waiting.slice(0, limit);
  const wholeDays = batch.filter((row) => dayOf(row) !== dayOf(following));
  return wholeDays.length > 0 ? wholeDays : batch;
}

export function dayOf(row: { postedAt: string }): string {
  return row.postedAt.slice(0, 10);
}
