/** Money always crosses the wire as integer minor units; format it only for display. */
export function formatMoney(amountMinor: number, currency: string): string {
  return new Intl.NumberFormat(undefined, {
    style: 'currency',
    currency,
    signDisplay: 'auto',
  }).format(amountMinor / 100);
}

/**
 * Parses "-12.34", "12,34" or "1,200" into minor units. Returns null when
 * unparseable.
 *
 * The last separator is the decimal point unless exactly three digits follow it,
 * which makes it a thousands separator: "1,200" is twelve hundred, not 1.2.
 */
export function parseMoney(input: string): number | null {
  const trimmed = input.replace(/\s/g, '');
  if (!/^-?[\d.,]*\d[\d.,]*$/.test(trimmed)) return null;

  const [, sign, digits] = /^(-?)(.*)$/.exec(trimmed) as unknown as [string, string, string];
  const decimalAt = Math.max(digits.lastIndexOf('.'), digits.lastIndexOf(','));
  const isGrouping = decimalAt > 0 && digits.length - decimalAt - 1 === 3;

  const whole = decimalAt === -1 || isGrouping ? digits : digits.slice(0, decimalAt);
  const fraction = decimalAt === -1 || isGrouping ? '' : digits.slice(decimalAt + 1);
  const amountMinor = Math.round(Number(`${whole.replace(/[.,]/g, '') || '0'}.${fraction}`) * 100);

  return sign === '-' ? 0 - amountMinor : amountMinor;
}

/** The plain figure to start an amount field from, which parseMoney reads back. */
export function toAmountInput(amountMinor: number): string {
  return (amountMinor / 100).toFixed(amountMinor % 100 === 0 ? 0 : 2);
}

export function formatDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;

  return date.toLocaleDateString(undefined, {
    year: 'numeric',
    month: 'short',
    day: '2-digit',
    // A bare date parses as midnight UTC, which is still the day before in any
    // timezone behind it.
    ...(iso.length === 10 ? { timeZone: 'UTC' } : {}),
  });
}

export function formatDateTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;

  return date.toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}
