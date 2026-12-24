import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { createOpenRouter } from '@openrouter/ai-sdk-provider';
import {
  APICallError,
  generateText,
  jsonSchema,
  type JSONSchema7,
  type LanguageModel,
  Output,
  RetryError,
  StreamProviderError,
} from 'ai';

import type { Config } from '../config.js';

/** Room for reasoning plus a small JSON answer; reasoning counts towards it. */
const MAX_OUTPUT_TOKENS = 16_000;

/**
 * The language model behind everything the app asks an AI.
 *
 * This is the only file that knows which provider that is. The model is offered
 * no tools except the ones a caller passes, so there is nothing to switch off.
 *
 * Without a key the app still runs: rules, imports and syncs do not need it.
 * Only asking the assistant something fails, and it says which variable to set.
 */
export class Assistant {
  /** Name of the model, for showing to the user. */
  readonly modelId: string;
  readonly #model: LanguageModel | null;

  constructor(config: Config, model: LanguageModel | null = createModel(config)) {
    this.modelId = config.aiModel;
    this.#model = model;
  }

  get configured(): boolean {
    return this.#model !== null;
  }

  get model(): LanguageModel {
    if (!this.#model) throw new AssistantError('The assistant needs AI_API_KEY to be set.');
    return this.#model;
  }

  /**
   * Asks one self-contained question and returns the JSON text of the answer.
   *
   * The schema is a request rather than a guarantee, because not every model
   * behind a gateway enforces it. Callers check every value they read.
   */
  async complete(
    prompt: string,
    schema: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<string> {
    const { model } = this;

    const result = await generateText({
      model,
      prompt,
      output: Output.object({ schema: jsonSchema(schema as JSONSchema7) }),
      maxOutputTokens: MAX_OUTPUT_TOKENS,
      abortSignal: AbortSignal.timeout(timeoutMs),
    }).catch((error: unknown) => {
      throw toAssistantError(error);
    });

    if (result.finishReason !== 'stop') {
      throw new AssistantError(describeFinish(result.finishReason));
    }

    return result.text;
  }
}

/**
 * OpenRouter unless AI_BASE_URL points somewhere else, in which case that is
 * taken to be an OpenAI-compatible API: OpenAI itself, Ollama, vLLM and so on.
 *
 * Reasoning is set here rather than per call because OpenRouter's package
 * ignores the AI SDK's own `reasoning` option without a warning.
 */
function createModel(config: Config): LanguageModel | null {
  if (config.aiBaseUrl) {
    return createOpenAICompatible({
      name: 'custom',
      baseURL: config.aiBaseUrl,
      ...(config.aiApiKey ? { apiKey: config.aiApiKey } : {}),
      includeUsage: true,
      supportsStructuredOutputs: true,
      transformRequestBody: (body) =>
        config.aiReasoning === 'none' ? body : { ...body, reasoning_effort: config.aiReasoning },
    })(config.aiModel);
  }

  if (!config.aiApiKey) return null;

  return createOpenRouter({ apiKey: config.aiApiKey, compatibility: 'strict' }).chat(
    config.aiModel,
    {
      reasoning: { effort: config.aiReasoning },
      // Claude only caches when asked. Every step of a conversation resends all
      // of it, so this is most of the cost of a long one.
      extraBody: { cache_control: { type: 'ephemeral' } },
    },
  );
}

/** A failure whose message is already fit to show to the user. */
export class AssistantError extends Error {}

/** Explains an answer that ended before it was finished. */
export function describeFinish(reason: string): string {
  switch (reason) {
    case 'length':
      return 'The answer was cut off because it grew too long.';
    case 'content-filter':
      return 'The model declined to answer that.';
    default:
      return `The assistant stopped early (${reason}).`;
  }
}

/**
 * Reduces a provider failure to a sentence.
 *
 * The original is deliberately not kept as the cause: it carries the whole
 * request, and these errors get logged, which would put bank transactions in
 * the log.
 */
export function toAssistantError(error: unknown): AssistantError {
  if (error instanceof AssistantError) return error;
  if (RetryError.isInstance(error)) return toAssistantError(error.lastError);

  const status =
    APICallError.isInstance(error) || StreamProviderError.isInstance(error)
      ? error.statusCode
      : undefined;

  switch (status) {
    case 401:
      return new AssistantError('The AI provider rejected the key. Check AI_API_KEY.');
    case 402:
      return new AssistantError('The AI provider account is out of credit.');
    case 429:
      return new AssistantError('The AI provider is rate limiting this key. Try again shortly.');
    default:
      return new AssistantError(
        error instanceof Error ? error.message : 'The assistant failed to respond.',
      );
  }
}
