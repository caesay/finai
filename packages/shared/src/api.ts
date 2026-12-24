/**
 * Contracts shared between the API server and the web client.
 * Keep this file free of runtime dependencies so both sides can import it cheaply.
 */

/** Response body of `GET /api/health`. */
export interface HealthResponse {
  status: 'ok';
  uptimeSeconds: number;
  version: string;
}

/** Response body of `GET /api/assistant/status`. */
export interface AssistantStatusResponse {
  /** True when a model can be reached. The key itself is not checked. */
  configured: boolean;
  /** Model the assistant runs on, as its provider names it. */
  model: string;
}

/** Shape returned by the API for any handled error. */
export interface ApiErrorResponse {
  error: {
    code: string;
    message: string;
  };
}
