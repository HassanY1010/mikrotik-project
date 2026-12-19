import {
  ExceptionFilter,
  Catch,
  ArgumentsHost,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
} from '@nestjs/common';
import type { Request, Response } from 'express';

export interface ApiErrorResponse {
  success: false;
  statusCode: number;
  message?: string;
  error: {
    code: string;
    message: string;
    details?: unknown;
  };
  timestamp: string;
  path: string;
  requestId?: string;
}

@Injectable()
@Catch(HttpException)
export class HttpExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(HttpExceptionFilter.name);

  catch(exception: HttpException, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();
    const request = ctx.getRequest<Request>();
    const status = exception.getStatus();
    const exceptionResponse = exception.getResponse();

    const requestId =
      (request.headers['x-request-id'] as string) || (request as unknown as { id?: string }).id;

    let errorCode = HttpStatus[status] || 'HTTP_EXCEPTION';
    let errorMessage = exception.message;
    let details: unknown = undefined;

    if (typeof exceptionResponse === 'object' && exceptionResponse !== null) {
      const resp = exceptionResponse as Record<string, unknown>;
      if (resp['code'] && typeof resp['code'] === 'string') {
        errorCode = resp['code'].trim();
      } else if (resp['error'] && typeof resp['error'] === 'string') {
        errorCode = resp['error'].toUpperCase().replace(/\s+/g, '_');
      }
      if (resp['message']) {
        if (Array.isArray(resp['message'])) {
          const msgs = (resp['message'] as unknown[]).map(String);
          errorMessage = msgs.length > 0 ? msgs.join(' | ') : 'Validation failed';
          details = resp['message'];
        } else {
          errorMessage = String(resp['message']);
        }
      }

      // Smart Legacy Reconciliation: TARGET_SELECTION_REQUIRED /
      // RECONCILIATION_BLOCKED carry the reconciliation `plan`, the server
      // `candidates`, the target `profileName` and the `ownership` verdict so
      // the client can render the disambiguation dialog. Without this the
      // structured payload would be dropped by the filter and the UI could
      // only show a sentence. Only ADDED fields — nothing existing changes.
      const structuredKeys = ['plan', 'candidates', 'profileName', 'ownership', 'ownershipReason'];
      const structured: Record<string, unknown> = {};
      for (const key of structuredKeys) {
        if (resp[key] !== undefined && resp[key] !== null) structured[key] = resp[key];
      }
      if (Object.keys(structured).length > 0) {
        details = typeof details === 'object' && details !== null && !Array.isArray(details)
          ? { ...(details as Record<string, unknown>), ...structured }
          : structured;
      }
    }

    const errorPayload: ApiErrorResponse = {
      success: false,
      statusCode: status,
      message: errorMessage,
      error: {
        code: errorCode,
        message: errorMessage,
        ...(details ? { details } : {}),
      },
      timestamp: new Date().toISOString(),
      path: request.url,
      ...(requestId ? { requestId } : {}),
    };

    if (status >= HttpStatus.INTERNAL_SERVER_ERROR) {
      this.logger.error(`HttpException ${status} [${errorCode}]: ${errorMessage}`, exception.stack);
    } else {
      // Silence benign browser favicon requests from cluttering logs
      if (!request.url.includes('favicon.ico')) {
        this.logger.warn(`HttpException ${status} [${errorCode}]: ${errorMessage}`);
      }
    }

    response.status(status).json(errorPayload);
  }
}
