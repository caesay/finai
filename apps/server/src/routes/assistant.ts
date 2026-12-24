import type { AssistantStatusResponse } from '@finai/shared';
import type { FastifyInstance } from 'fastify';

/**
 * Reports whether the assistant has a key to run on. It does not call the API,
 * so a key that is present but wrong still reads as configured.
 */
export async function assistantRoutes(app: FastifyInstance): Promise<void> {
  app.get('/assistant/status', async (): Promise<AssistantStatusResponse> => {
    return { configured: app.assistant.configured, model: app.assistant.modelId };
  });
}
