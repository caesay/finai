import { setTimeout as sleep } from 'node:timers/promises';

import type { ExchangeRateRepository } from '../db/repositories/exchange-rates.js';
import { RateError, type RateSource } from './fixer.js';

/** Fixer's free plan turns away requests that come faster than about one a second. */
const PAUSE_MS = 1_500;
const MAX_ATTEMPTS = 4;

export interface RateServiceDeps {
  repository: ExchangeRateRepository;
  /** null without a key. */
  source: RateSource | null;
  log: {
    info: (context: unknown, message: string) => void;
    warn: (context: unknown, message: string) => void;
  };
  pauseMs?: number;
}

/**
 * Fetches the exchange rates that are missing. The plan allows about a hundred
 * requests a month, so a day is only asked for once, and only if something
 * foreign happened on it.
 */
export class RateService {
  #running: Promise<void> | null = null;
  readonly #abort = new AbortController();

  constructor(private readonly deps: RateServiceDeps) {}

  /** Resolves when it has done what it can. Never fails: the next call tries again. */
  ensure(): Promise<void> {
    this.#running ??= this.#run().finally(() => {
      this.#running = null;
    });
    return this.#running;
  }

  /** Stops for good. Has to finish before the database is closed. */
  async stop(): Promise<void> {
    this.#abort.abort();
    await this.#running;
  }

  async #run(): Promise<void> {
    const { repository, source, log } = this.deps;
    if (!source || this.#abort.signal.aborted) return;

    let fetched = 0;
    try {
      const today = new Date().toISOString().slice(0, 10);
      for (const date of await repository.missingDates(today)) {
        if (fetched > 0) await this.#pause(1);
        const rates = await this.#fetch(source, date === today ? 'latest' : date);
        await repository.save(date, rates);
        fetched += 1;
      }
    } catch (error) {
      if (this.#abort.signal.aborted) return;
      const reason = error instanceof RateError ? error.message : 'unexpected error';
      log.warn({ reason, fetched }, 'could not fetch every exchange rate');
      return;
    }
    if (fetched > 0) log.info({ days: fetched }, 'fetched exchange rates');
  }

  async #fetch(source: RateSource, date: string): Promise<Map<string, number>> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await source(date, this.#abort.signal);
      } catch (error) {
        if (!(error instanceof RateError && error.temporary) || attempt === MAX_ATTEMPTS) {
          throw error;
        }
        await this.#pause(2 ** attempt);
      }
    }
  }

  async #pause(times: number): Promise<void> {
    await sleep((this.deps.pauseMs ?? PAUSE_MS) * times, undefined, { signal: this.#abort.signal });
  }
}
