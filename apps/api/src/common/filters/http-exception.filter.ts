// =============================================================================
// HttpExceptionFilter — Global error handler
// Memastikan tidak ada stack trace yang bocor ke client di production
// =============================================================================

import { ExceptionFilter, Catch, ArgumentsHost, HttpException, HttpStatus } from '@nestjs/common';
import { FastifyReply, FastifyRequest } from 'fastify';
import { captureException } from '@sentry/nestjs';
import { logError } from '@smk/logger';

interface ErrorResponse {
  statusCode: number;
  message: string | string[];
  error: string;
  timestamp: string;
  path: string;
  requestId?: string;
  code?:
    | 'ASSESSMENT_WRITE_BUSY'
    | 'JP_READ_BUSY'
    | 'AUTHORITY_UNAVAILABLE'
    | 'EXAM_DEVICE_CHANGED'
    | 'EXAM_DEADLINE'
    | 'EXAM_FOLLOW_UP_CHANGED'
    | 'EXAM_SLOT_PAGE_CHANGED'
    | 'RPP_VERSION_CONFLICT'
    | 'REMEDIAL_SCHEDULE_CONFLICT';
  remedialSchedule?: { opensAt: string; dueAt: string; durationMinutes: number };
}

@Catch()
export class HttpExceptionFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const reply = ctx.getResponse<FastifyReply>();
    const request = ctx.getRequest<FastifyRequest>();

    let statusCode = HttpStatus.INTERNAL_SERVER_ERROR;
    let message: string | string[] = 'Terjadi kesalahan pada server';
    let errorType = 'Internal Server Error';
    let safeCode: ErrorResponse['code'];
    let remedialSchedule: ErrorResponse['remedialSchedule'];

    if (exception instanceof HttpException) {
      statusCode = exception.getStatus();
      const exceptionResponse = exception.getResponse();

      if (typeof exceptionResponse === 'string') {
        message = exceptionResponse;
      } else if (typeof exceptionResponse === 'object' && exceptionResponse !== null) {
        const resp = exceptionResponse as Record<string, unknown>;
        message = (resp.message as string | string[]) || message;
        errorType = (resp.error as string) || exception.name;
        if (
          statusCode === 503 &&
          (resp.code === 'ASSESSMENT_WRITE_BUSY' ||
            resp.code === 'JP_READ_BUSY' ||
            resp.code === 'AUTHORITY_UNAVAILABLE')
        ) {
          safeCode = resp.code;
          reply.header('Retry-After', '2');
        } else if (
          statusCode === HttpStatus.CONFLICT &&
          (resp.code === 'EXAM_DEVICE_CHANGED' || resp.code === 'EXAM_DEADLINE' ||
            resp.code === 'EXAM_FOLLOW_UP_CHANGED' || resp.code === 'EXAM_SLOT_PAGE_CHANGED' ||
            resp.code === 'RPP_VERSION_CONFLICT')
        ) {
          safeCode = resp.code;
        }
        if (statusCode === HttpStatus.CONFLICT && resp.code === 'REMEDIAL_SCHEDULE_CONFLICT') {
          const schedule = resp.remedialSchedule as Partial<NonNullable<ErrorResponse['remedialSchedule']>> | undefined;
          if (typeof schedule?.opensAt === 'string' && typeof schedule.dueAt === 'string' &&
            typeof schedule.durationMinutes === 'number') {
            safeCode = resp.code;
            remedialSchedule = {
              opensAt: schedule.opensAt, dueAt: schedule.dueAt, durationMinutes: schedule.durationMinutes,
            };
          }
        }
      }

      // Kirim ke Sentry hanya untuk 5xx — 4xx (400/401/403/404/409/422) adalah noise
      if (statusCode >= HttpStatus.INTERNAL_SERVER_ERROR && !safeCode) {
        captureException(exception);
      }
    } else if (exception instanceof Error) {
      // Jangan expose detail error internal ke client
      if (process.env.NODE_ENV !== 'production') {
        message = exception.message;
      }

      logError('Unhandled exception', exception, {
        path: request.url,
        method: request.method,
      });

      // Semua unhandled non-HttpException error = 500 → selalu capture
      captureException(exception);
    }

    const response: ErrorResponse = {
      statusCode,
      message,
      error: errorType,
      timestamp: new Date().toISOString(),
      path: request.url,
      ...(safeCode ? { code: safeCode } : {}),
      ...(remedialSchedule ? { remedialSchedule } : {}),
    };

    reply.status(statusCode).send(response);
  }
}
