/** Months travel as YYYY-MM, which sorts and compares as plain text. */

export function currentMonth(): string {
  const now = new Date();
  return toMonth(now.getFullYear(), now.getMonth() + 1);
}

export function toMonth(year: number, number: number): string {
  return `${String(year).padStart(4, '0')}-${String(number).padStart(2, '0')}`;
}

export function yearOf(month: string): number {
  return Number(month.slice(0, 4));
}

export function monthNumber(month: string): number {
  return Number(month.slice(5, 7));
}

export function isMonth(value: string | null): value is string {
  return value !== null && /^\d{4}-(0[1-9]|1[0-2])$/.test(value);
}

export function shiftMonth(month: string, by: number): string {
  const date = new Date(Date.UTC(yearOf(month), monthNumber(month) - 1 + by, 1));
  return date.toISOString().slice(0, 7);
}

export function lastDayOf(month: string): string {
  return new Date(Date.UTC(yearOf(month), monthNumber(month), 0)).toISOString().slice(0, 10);
}

/** "August 2026". */
export function formatMonth(month: string): string {
  return `${monthName(monthNumber(month))} ${String(yearOf(month))}`;
}

export function monthName(number: number): string {
  return new Date(Date.UTC(2000, number - 1, 1)).toLocaleDateString(undefined, {
    month: 'long',
    timeZone: 'UTC',
  });
}
