import type { RuleInput } from '@finai/shared';
import { HOME_CURRENCY } from '@finai/shared';

import { formatMoney } from './money.js';

/** Puts what a rule is limited to in words, besides its pattern. */
export function describeLimits(
  { direction, minAmountMinor: min, maxAmountMinor: max }: RuleInput,
  accountName: string | null,
): string[] {
  return [
    direction === 'in' && 'money in only',
    direction === 'out' && 'money out only',
    accountName !== null && `${accountName} only`,
    describeAmount(min, max),
  ].filter((limit) => typeof limit === 'string');
}

/** Limits are in the home currency, whatever the account is held in. */
function describeAmount(min: number | null, max: number | null): string | null {
  const money = (amountMinor: number) => formatMoney(amountMinor, HOME_CURRENCY);

  if (min !== null && min === max) return `exactly ${money(min)}`;
  if (min !== null && max !== null) return `from ${money(min)} to ${money(max)}`;
  if (min !== null) return `at least ${money(min)}`;
  if (max !== null) return `at most ${money(max)}`;
  return null;
}
