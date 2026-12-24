import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

import fastifyStatic from '@fastify/static';
import type { LanguageModel } from 'ai';
import Fastify, { type FastifyInstance } from 'fastify';

import { Assistant } from './assistant/client.js';
import { ChatStore } from './chat/store.js';
import { createProviders, type ProviderRegistry } from './connections/providers/index.js';
import { startConnectionSync } from './connections/scheduler.js';
import type { Config } from './config.js';
import { openDatabase, openMemoryDatabase } from './db/client.js';
import { createRepositories, type Repositories } from './db/repositories/index.js';
import { createFixer } from './rates/fixer.js';
import { RateService } from './rates/service.js';
import { Reviewer } from './review/reviewer.js';
import { registerRoutes } from './routes/index.js';

/** `model` stands in for the configured one in tests. */
export async function buildApp(config: Config, model?: LanguageModel): Promise<FastifyInstance> {
  const app = Fastify({
    logger: {
      level: config.logLevel,
      transport: config.isProduction
        ? undefined
        : { target: 'pino-pretty', options: { translateTime: 'HH:MM:ss', ignore: 'pid,hostname' } },
    },
    trustProxy: true,
    // CSV uploads arrive as a JSON string body; the default 1 MB cap is well
    // under a year of statements.
    bodyLimit: 25 * 1024 * 1024,
  });

  // Fastify rejects `Content-Type: application/json` with an empty body, which
  // clients send routinely for POSTs that take no payload.
  app.addContentTypeParser<string>(
    'application/json',
    { parseAs: 'string' },
    (_request, body, done) => {
      if (body.trim() === '') {
        done(null, undefined);
        return;
      }

      try {
        done(null, JSON.parse(body));
      } catch (error) {
        done(error as Error, undefined);
      }
    },
  );

  const chatStore = new ChatStore(config.dataDir);
  await chatStore.init();

  // Tests run against a throwaway in-memory database.
  const database =
    config.databaseUrl === ':memory:' ? openMemoryDatabase() : openDatabase(config.dataDir);
  const repositories = createRepositories(database.db);
  const seeded = await repositories.categories.seedIfEmpty();
  if (seeded > 0) app.log.info({ seeded }, 'seeded default categories');

  await repositories.reviewRuns.closeInterrupted();

  const assistant = new Assistant(config, model);
  const rates = new RateService({
    repository: repositories.exchangeRates,
    source: config.fixerApiKey ? createFixer(config.fixerApiUrl, config.fixerApiKey) : null,
    log: app.log,
  });
  const reviewer = new Reviewer({ repositories, assistant, rates, log: app.log });

  app.decorate('config', config);
  app.decorate('assistant', assistant);
  app.decorate('reviewer', reviewer);
  app.decorate('rates', rates);
  app.decorate('chatStore', chatStore);
  app.decorate('repositories', repositories);
  app.decorate('providers', createProviders(config));
  app.addHook('onClose', async () => {
    // Rates first, because a review waits for them.
    await rates.stop();
    await reviewer.stop();
    database.close();
  });

  // Brings in the rates for anything that was here before there was a key.
  void rates.ensure();
  startConnectionSync(app);

  await app.register(registerRoutes, { prefix: '/api' });

  await registerWebClient(app, config);

  return app;
}

/**
 * In production the API container also serves the built React client.
 * In development Vite serves it instead and proxies /api to this server.
 */
async function registerWebClient(app: FastifyInstance, config: Config): Promise<void> {
  if (!config.webDist) return;

  const root = resolve(config.webDist);
  if (!existsSync(root)) {
    app.log.warn(
      { root },
      'WEB_DIST is set but the directory does not exist; skipping static files',
    );
    return;
  }

  await app.register(fastifyStatic, { root, wildcard: false });

  // SPA fallback: any non-API GET that did not match a file returns index.html.
  app.setNotFoundHandler((request, reply) => {
    if (request.method !== 'GET' || request.url.startsWith('/api')) {
      return reply.status(404).send({ error: { code: 'not_found', message: 'Not found' } });
    }
    return reply.sendFile('index.html');
  });

  app.log.info({ root }, 'serving web client');
}

declare module 'fastify' {
  interface FastifyInstance {
    config: Config;
    assistant: Assistant;
    chatStore: ChatStore;
    repositories: Repositories;
    providers: ProviderRegistry;
    reviewer: Reviewer;
    rates: RateService;
  }
}
