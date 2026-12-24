/** Contracts for the chat interface. */

export type ChatRole = 'user' | 'assistant';

export interface ChatMessage {
  id: string;
  role: ChatRole;
  text: string;
  createdAt: string;
}

/** Kinds of non-message work the agent reports while producing an answer. */
export type ChatActivityKind = 'reasoning' | 'tool';

export interface ChatActivity {
  id: string;
  kind: ChatActivityKind;
  /** Human-readable one-liner describing the activity. */
  text: string;
  status: 'in_progress' | 'completed' | 'failed';
}

export interface ChatThreadSummary {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  messageCount: number;
}

export interface ChatThread extends ChatThreadSummary {
  messages: ChatMessage[];
}

export interface ChatTokenUsage {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
}

/** Server-sent events emitted while a turn runs. */
export type ChatStreamEvent =
  | { type: 'message'; message: ChatMessage; complete: boolean }
  | { type: 'activity'; activity: ChatActivity }
  | { type: 'usage'; usage: ChatTokenUsage }
  | { type: 'error'; message: string }
  | { type: 'done' };

export interface SendMessageRequest {
  text: string;
}
