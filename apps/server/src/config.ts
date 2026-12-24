import { resolve } from 'node:path';

import { z } from 'zod';

import { FIXER_API_URL } from './rates/fixer.js';
import { LUNCHFLOW_API_URL } from './connections/providers/lunchflow.js';

/** Treats empty as unset, which is how docker-compose passes a missing variable. */
const withDefault = (fallback: string) =>
  z
    .string()
    .trim()
    .default('')
    .transform((value) => value || fallback);

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  /** Port the HTTP server listens on. */
  PORT: z.coerce.number().int().positive().default(3000),
  /** Bind address. 0.0.0.0 so the container is reachable from the host. */
  HOST: z.string().default('0.0.0.0'),
  LOG_LEVEL: z.enum(['silent', 'fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
  /**
   * Absolute or relative path to the built web client. When set, the server
   * serves it as static files and handles SPA fallback.
   */
  WEB_DIST: z.string().optional(),
  /** Pays for everything the assistant does. Empty leaves it switched off. */
  AI_API_KEY: z.string().trim().default(''),
  /** Model behind the chat, and the import and account suggestions. */
  AI_MODEL: withDefault('anthropic/claude-opus-5.6'),
  /** How hard the model thinks before it answers. */
  AI_REASONING: withDefault('medium').pipe(
    z.enum(['none', 'minimal', 'low', 'medium', 'high', 'xhigh']),
  ),
  /**
   * An OpenAI-compatible API to use instead of OpenRouter. The key becomes
   * optional, since a model served locally rarely wants one.
   */
  AI_BASE_URL: z.string().trim().default(''),
  /** Root for persisted application state (chat transcripts and the database). */
  DATA_DIR: z.string().default('./data'),
  /**
   * Where the database lives. Empty means a SQLite file inside DATA_DIR;
   * ':memory:' gives a throwaway database, which is what tests use. A Postgres
   * URL is the intended growth path.
   */
  DATABASE_URL: z.string().default(''),
  /** Base URL of the LunchFlow REST API. Overridable so tests can point at a stub. */
  LUNCHFLOW_API_URL: z.string().default(LUNCHFLOW_API_URL),
  /** Pays for exchange rates. Without it foreign amounts are shown unconverted. */
  FIXER_API_KEY: z.string().trim().default(''),
  FIXER_API_URL: z.string().default(FIXER_API_URL),
  /**
   * How often connections import new transactions on their own. 0 disables the
   * timer, leaving sync to the button on the Connections page.
   */
  CONNECTION_SYNC_INTERVAL_MINUTES: z.coerce.number().int().min(0).default(360),
});

export type Config = {
  nodeEnv: 'development' | 'test' | 'production';
  isProduction: boolean;
  port: number;
  host: string;
  logLevel: string;
  webDist: string | undefined;
  aiApiKey: string;
  aiModel: string;
  aiReasoning: 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';
  aiBaseUrl: string;
  dataDir: string;
  databaseUrl: string;
  lunchflowApiUrl: string;
  fixerApiKey: string;
  fixerApiUrl: string;
  connectionSyncIntervalMinutes: number;
  version: string;
};

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = envSchema.safeParse(env);

  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `  - ${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('\n');
    throw new Error(`Invalid environment configuration:\n${issues}`);
  }

  const value = parsed.data;

  return {
    nodeEnv: value.NODE_ENV,
    isProduction: value.NODE_ENV === 'production',
    port: value.PORT,
    host: value.HOST,
    logLevel: value.LOG_LEVEL,
    webDist: value.WEB_DIST,
    aiApiKey: value.AI_API_KEY,
    aiModel: value.AI_MODEL,
    aiReasoning: value.AI_REASONING,
    aiBaseUrl: value.AI_BASE_URL,
    dataDir: resolve(value.DATA_DIR),
    databaseUrl: value.DATABASE_URL,
    lunchflowApiUrl: value.LUNCHFLOW_API_URL.replace(/\/+$/, ''),
    fixerApiKey: value.FIXER_API_KEY,
    fixerApiUrl: value.FIXER_API_URL.replace(/\/+$/, ''),
    connectionSyncIntervalMinutes: value.CONNECTION_SYNC_INTERVAL_MINUTES,
    version: env.npm_package_version ?? '0.0.1',
  };
}
