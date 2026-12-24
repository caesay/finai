import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { ChatStreamEvent } from '@finai/shared';
import { APICallError, simulateReadableStream, tool } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { z } from 'zod';

import { Assistant } from '../assistant/client.js';
import { loadConfig } from '../config.js';
import { runTurn } from './service.js';
import { ChatStore } from './store.js';

type StreamResult = Awaited<ReturnType<MockLanguageModelV4['doStream']>>;
type StreamPart = StreamResult['stream'] extends ReadableStream<infer Part> ? Part : never;

let dataDir: string;
let store: ChatStore;

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'finai-turn-'));
  store = new ChatStore(dataDir);
  await store.init();
});

afterEach(async () => {
  await rm(dataDir, { recursive: true, force: true });
});

const tools = {
  list_accounts: tool({
    description: 'Lists accounts',
    inputSchema: z.object({}),
    execute: async () => '[{"name":"Current"}]',
  }),
  broken: tool({
    description: 'Never works',
    inputSchema: z.object({}),
    execute: async (): Promise<string> => {
      throw new Error('No such account');
    },
  }),
};

function step(reason: 'stop' | 'tool-calls' | 'length', ...parts: StreamPart[]): StreamResult {
  const finish: StreamPart = {
    type: 'finish',
    finishReason: { unified: reason, raw: undefined },
    usage: {
      inputTokens: { total: 10, noCache: 4, cacheRead: 6, cacheWrite: undefined },
      outputTokens: { total: 5, text: 5, reasoning: undefined },
    },
  };
  return { stream: simulateReadableStream({ chunks: [...parts, finish] }) };
}

function says(text: string): StreamPart[] {
  return [
    { type: 'text-start', id: '0' },
    { type: 'text-delta', id: '0', delta: text },
    { type: 'text-end', id: '0' },
  ];
}

function calls(toolName: string): StreamPart {
  return { type: 'tool-call', toolCallId: `call-${toolName}`, toolName, input: '{}' };
}

/** A model that gives these responses in order, and records what it was sent. */
function scripted(...steps: StreamResult[]): MockLanguageModelV4 {
  return new MockLanguageModelV4({ doStream: steps });
}

async function turn(
  model: MockLanguageModelV4,
  threadId: string,
  text: string,
  signal = new AbortController().signal,
): Promise<{ events: ChatStreamEvent[]; error: string | null }> {
  const thread = await store.get(threadId);
  if (!thread) throw new Error('no thread');

  const assistant = new Assistant(loadConfig({}), model);
  const events: ChatStreamEvent[] = [];

  try {
    for await (const event of runTurn({ assistant, store, tools }, thread, text, signal)) {
      events.push(event);
    }
  } catch (error) {
    return { events, error: (error as Error).message };
  }
  return { events, error: null };
}

function activityOf(events: ChatStreamEvent[]): string[] {
  return events.flatMap((event) =>
    event.type === 'activity' ? [`${event.activity.text}:${event.activity.status}`] : [],
  );
}

test('runs the tools the model asks for and stores its answer', async () => {
  const { id } = await store.create();
  const model = scripted(
    step('tool-calls', calls('list_accounts')),
    step('stop', ...says('You have one account.')),
  );

  const { events, error } = await turn(model, id, 'What do I have?');

  expect(error).toBeNull();
  expect(activityOf(events)).toEqual(['list_accounts:in_progress', 'list_accounts:completed']);
  expect(events.at(-1)).toEqual({
    type: 'usage',
    usage: { inputTokens: 20, cachedInputTokens: 12, outputTokens: 10 },
  });
  expect((await store.get(id))?.messages.map((message) => message.text)).toEqual([
    'What do I have?',
    'You have one account.',
  ]);
  expect(JSON.stringify(model.doStreamCalls[1]?.prompt)).toContain('Current');
});

test('offers the model exactly the tools it is given', async () => {
  const { id } = await store.create();
  const model = scripted(step('stop', ...says('Hello.')));

  await turn(model, id, 'Hi');

  expect(model.doStreamCalls[0]?.tools?.map((offered) => offered.name)).toEqual([
    'list_accounts',
    'broken',
  ]);
});

test('a tool that fails is reported to the model and the turn carries on', async () => {
  const { id } = await store.create();
  const model = scripted(step('tool-calls', calls('broken')), step('stop', ...says('Sorry.')));

  const { events, error } = await turn(model, id, 'Try it');

  expect(error).toBeNull();
  expect(activityOf(events)).toEqual(['broken:in_progress', 'broken:failed']);
  expect(JSON.stringify(model.doStreamCalls[1]?.prompt)).toContain('No such account');
});

test('the next turn is sent the earlier one, tool results included', async () => {
  const { id } = await store.create();
  await turn(
    scripted(step('tool-calls', calls('list_accounts')), step('stop', ...says('One.'))),
    id,
    'How many accounts?',
  );

  const next = scripted(step('stop', ...says('Current.')));
  await turn(next, id, 'Which one?');

  expect(next.doStreamCalls[0]?.prompt.map((message) => message.role)).toEqual([
    'system',
    'user',
    'assistant',
    'tool',
    'assistant',
    'user',
  ]);
});

test('stopping a turn keeps finished steps and leaves no call unanswered', async () => {
  const { id } = await store.create();
  const abort = new AbortController();
  const model = new MockLanguageModelV4({
    doStream: async () => {
      if (model.doStreamCalls.length === 1) return step('tool-calls', calls('list_accounts'));
      abort.abort();
      throw abort.signal.reason;
    },
  });
  await turn(model, id, 'How many accounts?', abort.signal);

  const next = scripted(step('stop', ...says('One.')));
  const { error } = await turn(next, id, 'Well?');

  expect(error).toBeNull();
  expect(next.doStreamCalls[0]?.prompt.map((message) => message.role)).toEqual([
    'system',
    'user',
    'assistant',
    'tool',
    'user',
  ]);
});

test('an answer that is cut off says so', async () => {
  const { id } = await store.create();

  const { error } = await turn(scripted(step('length', ...says('You have'))), id, 'Tell me');

  expect(error).toContain('cut off');
});

test('a rejected key is explained without repeating the conversation', async () => {
  const { id } = await store.create();
  const model = new MockLanguageModelV4({
    doStream: async () => {
      throw new APICallError({
        message: 'Unauthorized',
        url: 'https://example.com',
        requestBodyValues: { messages: ['private'] },
        statusCode: 401,
      });
    },
  });

  const { error } = await turn(model, id, 'Hi');

  expect(error).toContain('Check AI_API_KEY');
});
