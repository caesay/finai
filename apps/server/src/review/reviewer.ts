import type { ReviewEntry, ReviewRunSummary, ReviewStatus, Transaction } from '@finai/shared';
import { type ContentPart, generateText, isStepCount, type ModelMessage, type ToolSet } from 'ai';

import { type Assistant, toAssistantError } from '../assistant/client.js';
import { createSubscriptionTools, createTools } from '../assistant/tools.js';
import type { Repositories } from '../db/repositories/index.js';
import type { RateService } from '../rates/service.js';
import { describeHistory, SCAN_INSTRUCTIONS } from '../subscriptions/prompt.js';
import { matchPayments } from '../subscriptions/service.js';
import { applyRules } from './apply.js';
import { BATCH_SIZE, dayOf, takeBatch } from './batch.js';
import { describeBatch, describeUnsettled, isUnsettled, REVIEW_INSTRUCTIONS } from './prompt.js';

/** Covers reasoning as well as the tool calls, for each step. */
const MAX_OUTPUT_TOKENS = 32_000;

/** Model calls one attempt at a batch may take, so a confused one cannot spend forever. */
const MAX_STEPS = 40;

/** Times it is told what it left undone before the batch is let go as it is. */
const MAX_REMINDERS = 2;

const BATCH_TIMEOUT_MS = 20 * 60_000;

export interface ReviewerDeps {
  repositories: Repositories;
  assistant: Assistant;
  rates: RateService;
  log: {
    info: (context: unknown, message: string) => void;
    warn: (context: unknown, message: string) => void;
  };
}

/**
 * Works through newly imported transactions in the background.
 *
 * What is waiting lives in the database, so a review that is interrupted or
 * fails loses nothing: the batch it was on is still queued and is picked up by
 * the next start. There is one review at a time, however many imports ask.
 */
export class Reviewer {
  #running: Promise<void> | null = null;
  /** Set when more arrived while a review was finishing. */
  #again = false;
  /** Set when a search through history for subscriptions was asked for, until it is over. */
  #scanning = false;
  readonly #abort = new AbortController();
  #batch: ReviewStatus['batch'] = null;
  #error: string | null = null;
  #unresolved = 0;

  constructor(private readonly deps: ReviewerDeps) {}

  /** Returns at once. Call it whenever something has been imported. */
  start(): void {
    if (this.#abort.signal.aborted) return;
    this.#again = true;
    this.#running ??= this.#run();
  }

  /** Looks through all of history for subscriptions, after any import that is waiting. */
  findSubscriptions(): void {
    this.#scanning = true;
    this.start();
  }

  /** Resolves when there is nothing in progress. */
  async idle(): Promise<void> {
    await this.#running;
  }

  /** Stops for good. Has to finish before the database is closed. */
  async stop(): Promise<void> {
    this.#abort.abort();
    await this.#running;
  }

  async status(): Promise<ReviewStatus> {
    const [pending, openDecisions, suggestedSubscriptions] = await Promise.all([
      this.deps.repositories.reviewQueue.count(),
      this.deps.repositories.decisions.countOpen(),
      this.deps.repositories.subscriptions.countSuggested(),
    ]);
    return {
      configured: this.deps.assistant.configured,
      running: this.#running !== null,
      pending,
      batch: this.#batch,
      error: this.#error,
      unresolved: this.#unresolved,
      openDecisions,
      scanning: this.#scanning,
      suggestedSubscriptions,
    };
  }

  async #run(): Promise<void> {
    this.#error = null;
    this.#unresolved = 0;
    try {
      while (this.#again && !this.#abort.signal.aborted) {
        this.#again = false;
        // Limits on rules and subscriptions compare converted amounts.
        await this.deps.rates.ensure();
        await matchPayments(this.deps.repositories);
        await this.#drain();
        if (this.#scanning) {
          await this.#scan();
          this.#scanning = false;
        }
      }
    } catch (error) {
      if (!this.#abort.signal.aborted) {
        // Reduced to a sentence: the original can carry the transactions.
        this.#error = toAssistantError(error).message;
        this.deps.log.warn({ error: this.#error }, 'transaction review stopped early');
      }
    } finally {
      this.#batch = null;
      this.#scanning = false;
      this.#running = null;
    }
  }

  async #drain(): Promise<void> {
    const { repositories, assistant } = this.deps;

    for (;;) {
      const waiting = await repositories.reviewQueue.list();
      if (waiting.length === 0 || this.#abort.signal.aborted) return;

      // All of them rather than just the next batch, so that an import is
      // mostly categorized long before the assistant reaches the end of it.
      await applyRules(
        repositories,
        waiting.map((row) => row.id),
      );
      if (!assistant.configured) return;

      const batch = takeBatch(waiting, BATCH_SIZE);
      const [first, last] = [batch[0], batch.at(-1)];
      if (!first || !last) return;

      const dates = { from: dayOf(first), to: dayOf(last) };
      this.#batch = { ...dates, count: batch.length };
      const ids = batch.map((row) => row.id);
      this.#unresolved += await this.#review(ids, dates);
      await repositories.reviewQueue.remove(ids);
    }
  }

  /**
   * Reviews one batch and returns how many transactions it could not settle.
   * The conversation is saved as it goes, so a failure can be looked into too.
   */
  async #review(ids: string[], batch: { from: string; to: string }): Promise<number> {
    const { repositories } = this.deps;
    return this.#record({ ...batch, kind: 'import', transactionCount: ids.length }, (runId) => ({
      instructions: REVIEW_INSTRUCTIONS,
      question: async () =>
        describeBatch(repositories, await repositories.transactions.getMany(ids)),
      tools: createTools(repositories, { source: 'review', runId, batch: new Set(ids) }),
      unsettled: () => this.#unsettled(ids),
    }));
  }

  /** Subscriptions are found import by import after this, which only covers what came before. */
  async #scan(): Promise<void> {
    const { repositories, assistant } = this.deps;
    if (!assistant.configured || this.#abort.signal.aborted) return;

    const rows = await repositories.transactions.ruleSubjects();
    const [newest, oldest] = [rows[0], rows.at(-1)];
    if (!newest || !oldest) return;

    await this.#record(
      {
        kind: 'subscriptions',
        from: dayOf(oldest),
        to: dayOf(newest),
        transactionCount: rows.length,
      },
      (runId) => ({
        instructions: SCAN_INSTRUCTIONS,
        question: () => describeHistory(repositories, rows),
        tools: createSubscriptionTools(repositories, runId),
        unsettled: () => Promise.resolve([]),
      }),
    );
  }

  /** Has a conversation and keeps all of it, along with how it ended. */
  async #record(
    run: Pick<ReviewRunSummary, 'kind' | 'from' | 'to' | 'transactionCount'>,
    prepare: (runId: string) => Task,
  ): Promise<number> {
    const { repositories, assistant, log } = this.deps;
    const runId = await repositories.reviewRuns.start({ ...run, model: assistant.modelId });
    const task = prepare(runId);
    const transcript: ReviewEntry[] = [{ type: 'prompt', text: task.instructions }];
    const usage = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };

    try {
      const unresolved = await this.#converse(task, runId, transcript, usage);
      await repositories.reviewRuns.save(runId, { status: 'done', unresolved });
      log.info(
        { kind: run.kind, transactions: run.transactionCount, unresolved, ...usage },
        'review finished',
      );
      return unresolved;
    } catch (error) {
      await repositories.reviewRuns.save(runId, {
        status: 'failed',
        error: this.#abort.signal.aborted
          ? 'The server stopped during this review.'
          : toAssistantError(error).message,
      });
      throw error;
    }
  }

  async #converse(
    { instructions, question, tools, unsettled: findUnsettled }: Task,
    runId: string,
    transcript: ReviewEntry[],
    usage: { inputTokens: number; cachedInputTokens: number; outputTokens: number },
  ): Promise<number> {
    const { repositories, assistant } = this.deps;
    const signal = AbortSignal.any([this.#abort.signal, AbortSignal.timeout(BATCH_TIMEOUT_MS)]);
    const messages: ModelMessage[] = [];

    const ask = async (text: string): Promise<void> => {
      messages.push({ role: 'user', content: text });
      transcript.push({ type: 'prompt', text });
      await repositories.reviewRuns.save(runId, { transcript });
    };

    await ask(await question());

    for (let reminders = 0; ; reminders += 1) {
      const result = await generateText({
        model: assistant.model,
        instructions,
        messages: [...messages],
        tools,
        stopWhen: isStepCount(MAX_STEPS),
        maxOutputTokens: MAX_OUTPUT_TOKENS,
        abortSignal: signal,
        onStepEnd: async (step) => {
          transcript.push(...toEntries(step.content));
          usage.inputTokens += step.usage.inputTokens ?? 0;
          usage.cachedInputTokens += step.usage.inputTokenDetails.cacheReadTokens ?? 0;
          usage.outputTokens += step.usage.outputTokens ?? 0;
          await repositories.reviewRuns.save(runId, { transcript, ...usage });
        },
      });

      const unsettled = await findUnsettled();
      if (unsettled.length === 0 || reminders === MAX_REMINDERS) return unsettled.length;

      messages.push(...result.responseMessages);
      await ask(describeUnsettled(unsettled));
    }
  }

  async #unsettled(ids: string[]) {
    const { transactions, reviewQueue } = this.deps.repositories;
    // Anything that has left the queue has been dealt with by the user.
    const waiting = new Set((await reviewQueue.list()).map((row) => row.id));
    const rows = await transactions.getMany(ids.filter((id) => waiting.has(id)));
    return rows.filter(isUnsettled);
  }
}

interface Task {
  instructions: string;
  /** The first message, with everything it needs to begin. */
  question: () => Promise<string>;
  tools: ToolSet;
  /** What it has left undone, to be reminded of. */
  unsettled: () => Promise<Transaction[]>;
}

/** A step holds its tool calls and their results separately; a reader wants them together. */
function toEntries(content: ContentPart<ToolSet>[]): ReviewEntry[] {
  const outcomes = new Map<string, { output: string; failed: boolean }>();
  for (const part of content) {
    if (part.type === 'tool-result') {
      outcomes.set(part.toolCallId, { output: asText(part.output), failed: false });
    } else if (part.type === 'tool-error') {
      outcomes.set(part.toolCallId, { output: asText(part.error), failed: true });
    }
  }

  return content.flatMap((part): ReviewEntry[] => {
    switch (part.type) {
      case 'reasoning':
      case 'text':
        return part.text.trim() ? [{ type: part.type, text: part.text.trim() }] : [];
      case 'tool-call':
        return [
          {
            type: 'tool',
            name: part.toolName,
            input: asText(part.input),
            ...(outcomes.get(part.toolCallId) ?? { output: 'No result.', failed: true }),
          },
        ];
      default:
        return [];
    }
  });
}

function asText(value: unknown): string {
  if (typeof value === 'string') return value;
  return value instanceof Error ? value.message : JSON.stringify(value);
}
