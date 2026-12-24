import { HOME_CURRENCY } from '@finai/shared';
import { sql, type SQL, type SQLWrapper } from 'drizzle-orm';

import type { Db } from '../client.js';
import { exchangeRates } from '../schema.js';

/**
 * Conversions are worked out when they are read, like balances, so changing a
 * date or an amount cannot leave a stale figure behind. These build the SQL.
 */

/** What a currency was worth on the day of a timestamp. null when not known. */
export function rateOn(currency: SQLWrapper, at: SQLWrapper): SQL<number | null> {
  return sql<number | null>`(case when ${currency} = ${HOME_CURRENCY} then 1.0 else (
    select fx.rate from exchange_rates fx
    where fx.currency = ${currency} and fx.date = substr(${at}, 1, 10)
  ) end)`;
}

/** An amount in the home currency at that day's rate. null when that is not known. */
export function homeAmount(
  amount: SQLWrapper,
  currency: SQLWrapper,
  at: SQLWrapper,
): SQL<number | null> {
  return sql<number | null>`(case
    when ${currency} = ${HOME_CURRENCY} or ${amount} = 0 then ${amount}
    else cast(round(${amount} * ${rateOn(currency, at)}) as integer)
  end)`;
}

/** The newest rate there is for a currency. */
export function latestRate(currency: SQLWrapper): SQL<number | null> {
  return sql<number | null>`(case when ${currency} = ${HOME_CURRENCY} then 1.0 else (
    select fx.rate from exchange_rates fx
    where fx.currency = ${currency} order by fx.date desc limit 1
  ) end)`;
}

export class ExchangeRateRepository {
  constructor(private readonly db: Db) {}

  /**
   * Days that need fetching, newest first: those with a foreign transaction, and
   * today when anything foreign is held or subscribed to. Every currency of a day
   * is stored at once, so a day that has any is done. Nothing is known about the
   * future, and an amount of zero needs no rate.
   */
  async missingDates(today: string): Promise<string[]> {
    const rows = await this.db.all<{ date: string }>(sql`
      select wanted.date as date from (
        select substr(line.posted_at, 1, 10) as date
        from postings line inner join accounts on accounts.id = line.account_id
        where accounts.currency <> ${HOME_CURRENCY} and line.amount_minor <> 0
        union
        select ${today} where exists (
          select 1 from accounts where currency <> ${HOME_CURRENCY}
          union all
          select 1 from subscriptions
          where currency <> ${HOME_CURRENCY} and status <> 'dismissed'
        )
      ) wanted
      where wanted.date <= ${today}
        and not exists (select 1 from exchange_rates fx where fx.date = wanted.date)
      order by wanted.date desc
    `);
    return rows.map((row) => row.date);
  }

  async save(date: string, rates: Map<string, number>): Promise<void> {
    const rows = [...rates].map(([currency, rate]) => ({ currency, date, rate }));
    if (rows.length === 0) return;
    await this.db.insert(exchangeRates).values(rows).onConflictDoNothing();
  }

  /** The newest rate of every currency there is one for. */
  async latest(): Promise<Map<string, number>> {
    const rows = await this.db.all<{ currency: string; rate: number }>(sql`
      select currency, rate from exchange_rates fx
      where date = (select max(date) from exchange_rates where currency = fx.currency)
    `);
    return new Map([...rows.map((row) => [row.currency, row.rate] as const), [HOME_CURRENCY, 1]]);
  }
}
