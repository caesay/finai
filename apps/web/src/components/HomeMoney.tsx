import { HOME_CURRENCY } from '@finai/shared';

import { formatMoney } from '../lib/money.js';

/**
 * An amount in the home currency, with what the bank said underneath when that
 * was something else. Without a rate only the bank's own figure is shown.
 */
export function HomeMoney({
  amountMinor,
  currency,
  homeAmountMinor,
  exchangeRate = null,
}: {
  amountMinor: number;
  currency: string;
  homeAmountMinor: number | null;
  /** Shown as a tooltip. */
  exchangeRate?: number | null;
}) {
  const native = formatMoney(amountMinor, currency);
  if (currency === HOME_CURRENCY) return <span>{native}</span>;

  return (
    <span
      className="home-money"
      title={
        exchangeRate === null
          ? undefined
          : `1 ${currency} = ${exchangeRate.toFixed(4)} ${HOME_CURRENCY} on the day`
      }
    >
      <span>{homeAmountMinor === null ? native : formatMoney(homeAmountMinor, HOME_CURRENCY)}</span>
      <span className="dim cell-note">{homeAmountMinor === null ? 'no rate yet' : native}</span>
    </span>
  );
}
