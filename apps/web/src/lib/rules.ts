import type { RuleInput } from '@finai/shared';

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

/** Without a currency, because a rule for every account does not have one. */
function describeAmount(min: number | null, max: number | null): string | null {
  const plain = (amountMinor: number) => (amountMinor / 100).toFixed(2);

  if (min !== null && min === max) return `exactly ${plain(min)}`;
  if (min !== null && max !== null) return `from ${plain(min)} to ${plain(max)}`;
  if (min !== null) return `at least ${plain(min)}`;
  if (max !== null) return `at most ${plain(max)}`;
  return null;
}
