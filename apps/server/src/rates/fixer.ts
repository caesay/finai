import { HOME_CURRENCY } from '@finai/shared';
import { z } from 'zod';

export const FIXER_API_URL = 'https://data.fixer.io/api';

const REQUEST_TIMEOUT_MS = 15_000;

/** Fixer's codes for asking too quickly, as opposed to having used up the month. */
const TOO_FAST = 106;

const responseSchema = z.union([
  z.object({ success: z.literal(true), rates: z.record(z.string(), z.number().positive()) }),
  z.object({
    success: z.literal(false),
    error: z.object({ code: z.number(), type: z.string().optional(), info: z.string().optional() }),
  }),
]);

export class RateError extends Error {
  constructor(
    message: string,
    /** True when the same request is worth repeating in a moment. */
    readonly temporary: boolean,
  ) {
    super(message);
  }
}

/** What every currency was worth in the home currency on a day. */
export type RateSource = (
  date: string | 'latest',
  signal: AbortSignal,
) => Promise<Map<string, number>>;

/**
 * The free plan only quotes against the euro, so rates are crossed through it.
 * Asking for every currency costs the same as asking for one.
 */
export function createFixer(apiUrl: string, apiKey: string): RateSource {
  return async (date, signal) => {
    // Fixer only takes the key in the URL, so neither may end up in an error.
    const url = `${apiUrl}/${date}?access_key=${encodeURIComponent(apiKey)}`;

    let body: unknown;
    try {
      const response = await fetch(url, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
      });
      body = await response.json();
    } catch {
      throw new RateError('Fixer could not be reached', false);
    }

    const parsed = responseSchema.safeParse(body);
    if (!parsed.success) throw new RateError('Fixer sent something unexpected', false);
    if (!parsed.data.success) {
      const { code, type } = parsed.data.error;
      throw new RateError(`Fixer refused: ${type ?? 'error'} (${String(code)})`, code === TOO_FAST);
    }

    const perEuro = parsed.data.rates;
    const home = perEuro[HOME_CURRENCY];
    if (home === undefined) throw new RateError(`Fixer has no rate for ${HOME_CURRENCY}`, false);
    return new Map(
      Object.entries({ EUR: 1, ...perEuro }).map(([code, rate]) => [code, home / rate]),
    );
  };
}
