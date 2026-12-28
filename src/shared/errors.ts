
/**
 * An error the caller may see. Throw it anywhere below a route; the server turns it into
 * `{ error, code?, ...details }` with this status (see shared/http/error-handler.ts).
 */
export class AppError extends Error {
  readonly status: number;
  readonly code: string | undefined;
  readonly details: Record<string, unknown>;
  constructor(status: number, message: string, options: { code?: string; details?: Record<string, unknown> } = {}) {
    super(message);
    this.status = status;
    this.code = options.code;
    this.details = options.details ?? {};
  }
}

export const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));
