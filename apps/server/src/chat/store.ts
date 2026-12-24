import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { ChatMessage, ChatThread } from '@finai/shared';
import type { ModelMessage } from 'ai';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The conversation as the model sees it, tool calls and reasoning included. */
export interface ChatHistory {
  /** Identifies the model, instructions and tools the messages came from. */
  fingerprint: string;
  messages: ModelMessage[];
}

/** What a thread's file holds; `history` never leaves the server. */
type StoredThread = ChatThread & { history?: ChatHistory };

/**
 * Chat transcripts on disk, one JSON file per thread.
 *
 * Each file holds the conversation twice: the messages the UI renders, and the
 * history a model has to be sent again on every request. Deliberately
 * file-based: a single-user homelab deployment does not need a database for
 * this, and swapping in SQLite later only touches this module.
 */
export class ChatStore {
  readonly #dir: string;
  /** Serializes read-modify-write cycles so concurrent turns cannot clobber each other. */
  #queue: Promise<unknown> = Promise.resolve();

  constructor(dataDir: string) {
    this.#dir = join(dataDir, 'chat');
  }

  async init(): Promise<void> {
    await mkdir(this.#dir, { recursive: true });
  }

  async create(): Promise<ChatThread> {
    const now = new Date().toISOString();
    const thread: ChatThread = {
      id: randomUUID(),
      title: 'New chat',
      createdAt: now,
      updatedAt: now,
      messageCount: 0,
      messages: [],
    };

    await this.#write(thread);
    return thread;
  }

  async get(id: string): Promise<ChatThread | null> {
    const stored = await this.#read(id);
    if (!stored) return null;

    const { history: _history, ...thread } = stored;
    return thread;
  }

  /** The saved history, or null if there is none under this fingerprint. */
  async history(id: string, fingerprint: string): Promise<ModelMessage[] | null> {
    const history = (await this.#read(id))?.history;
    return history?.fingerprint === fingerprint ? history.messages : null;
  }

  async delete(id: string): Promise<void> {
    if (!UUID_PATTERN.test(id)) return;
    await rm(this.#path(id), { force: true });
  }

  /** Appends a message and refreshes the derived title and counters. */
  async appendMessage(id: string, message: ChatMessage): Promise<void> {
    await this.#update(id, (thread) => {
      thread.messages.push(message);
      thread.messageCount = thread.messages.length;
      thread.updatedAt = message.createdAt;

      if (thread.title === 'New chat' && message.role === 'user') {
        thread.title = deriveTitle(message.text);
      }
    });
  }

  async saveHistory(id: string, history: ChatHistory): Promise<void> {
    await this.#update(id, (thread) => {
      thread.history = history;
    });
  }

  #path(id: string): string {
    return join(this.#dir, `${id}.json`);
  }

  async #read(id: string): Promise<StoredThread | null> {
    if (!UUID_PATTERN.test(id)) return null;

    try {
      return JSON.parse(await readFile(this.#path(id), 'utf8')) as StoredThread;
    } catch (error) {
      if (isNotFound(error)) return null;
      throw error;
    }
  }

  async #update(id: string, mutate: (thread: StoredThread) => void): Promise<void> {
    const run = this.#queue.then(async () => {
      const thread = await this.#read(id);
      if (!thread) throw new Error(`Unknown chat thread: ${id}`);
      mutate(thread);
      await this.#write(thread);
    });

    // Keep the chain alive even when a caller's operation rejects.
    this.#queue = run.catch(() => undefined);
    await run;
  }

  /** Write to a temporary file first so a crash cannot truncate a transcript. */
  async #write(thread: StoredThread): Promise<void> {
    const target = this.#path(thread.id);
    const temporary = `${target}.tmp`;
    await writeFile(temporary, JSON.stringify(thread, null, 2), 'utf8');
    await rename(temporary, target);
  }
}

function deriveTitle(text: string): string {
  const firstLine = text.trim().split('\n')[0] ?? '';
  const trimmed = firstLine.slice(0, 60);
  return trimmed.length < firstLine.length ? `${trimmed}…` : trimmed || 'New chat';
}

function isNotFound(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === 'ENOENT';
}
