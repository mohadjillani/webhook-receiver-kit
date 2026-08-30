import express, {
  type NextFunction,
  type Request,
  type RequestHandler,
  type Response,
} from 'express';
import { httpStatus, type Outcome } from '../core/outcomes.js';
import type { Delivery, Receiver } from '../core/receiver.js';

export interface ExpressWebhookOptions {
  /** Maximum body size, as bytes or a `bytes` string. Refused with 413 before verification. Default `1mb`. */
  limit?: number | string;
  /**
   * Media type(s) the endpoint accepts, matched with `req.is()`. Anything else
   * is refused with 415 before the body is read. `false` accepts any type.
   * Default `application/json`.
   */
  contentType?: string | readonly string[] | false;
  /** Seconds sent in `Retry-After` on 503. Default 30. */
  retryAfterSeconds?: number;
  /** Replace the default response rendering. */
  respond?: (outcome: Outcome, req: Request, res: Response) => void;
}

const DEFAULT_LIMIT = '1mb';
const DEFAULT_CONTENT_TYPE = 'application/json';
const DEFAULT_RETRY_AFTER = 30;

/**
 * Mount a receiver on an Express 5 app:
 *
 *     app.post('/webhooks/stripe', webhookHandler(receiver));
 *
 * The handler owns the raw body. It must run before any JSON body parser on
 * the same path, or the signed bytes are gone by the time it sees the
 * request. That mistake is detected and answered with 500 rather than
 * silently accepting nothing.
 */
export function webhookHandler(
  receiver: Receiver,
  options: ExpressWebhookOptions = {},
): RequestHandler[] {
  const contentType = options.contentType ?? DEFAULT_CONTENT_TYPE;
  const respond =
    options.respond ?? defaultRespond(options.retryAfterSeconds ?? DEFAULT_RETRY_AFTER);

  const settle = (outcome: Outcome, req: Request, res: Response, delivery?: Delivery): void => {
    if (delivery === undefined) {
      receiver.report(outcome, {
        rawBody: Buffer.alloc(0),
        headers: req.headers,
      });
    }
    respond(outcome, req, res);
  };

  const checkContentType: RequestHandler = (req, res, next) => {
    if (contentType === false || req.is(contentType as string | string[])) {
      next();
      return;
    }
    settle({ status: 'rejected', reason: 'unsupported_media_type' }, req, res);
  };

  const readRaw = express.raw({ type: () => true, limit: options.limit ?? DEFAULT_LIMIT });

  const tooLarge = (err: unknown, req: Request, res: Response, next: NextFunction): void => {
    if (isHttpError(err) && err.status === 413) {
      settle({ status: 'rejected', reason: 'body_too_large' }, req, res);
      return;
    }
    next(err);
  };

  const handle: RequestHandler = async (req, res, next) => {
    const rawBody = rawBodyOf(req);
    if (rawBody === undefined) {
      settle({ status: 'rejected', reason: 'raw_body_unavailable' }, req, res);
      return;
    }
    try {
      const delivery: Delivery = { rawBody, headers: req.headers };
      const outcome = await receiver.handle(delivery);
      settle(outcome, req, res, delivery);
    } catch (error) {
      next(error);
    }
  };

  return [checkContentType, readRaw, tooLarge as unknown as RequestHandler, handle];
}

/**
 * The bytes the provider signed, or `undefined` when a parser upstream has
 * already turned them into something else.
 */
function rawBodyOf(req: Request): Buffer | undefined {
  const body: unknown = req.body;
  if (Buffer.isBuffer(body)) return body;
  if (body === undefined) return Buffer.alloc(0);
  // body-parser leaves `{}` for requests without a body; anything else means
  // another parser ran first.
  if (
    typeof body === 'object' &&
    body !== null &&
    Object.keys(body).length === 0 &&
    !hasBody(req)
  ) {
    return Buffer.alloc(0);
  }
  return undefined;
}

function hasBody(req: Request): boolean {
  if (req.headers['transfer-encoding'] !== undefined) return true;
  const length = req.headers['content-length'];
  return length !== undefined && length !== '0';
}

function isHttpError(err: unknown): err is { status: number } {
  return (
    typeof err === 'object' &&
    err !== null &&
    typeof (err as { status?: unknown }).status === 'number'
  );
}

const BODY_BY_STATUS: Record<number, string> = {
  400: 'bad_request',
  401: 'unauthorized',
  413: 'payload_too_large',
  415: 'unsupported_media_type',
  500: 'internal_error',
  503: 'service_unavailable',
};

function defaultRespond(retryAfterSeconds: number) {
  return (outcome: Outcome, _req: Request, res: Response): void => {
    const status = httpStatus(outcome);
    if (status === 503) res.setHeader('Retry-After', String(retryAfterSeconds));
    if (outcome.status === 'rejected') {
      res.status(status).json({ error: BODY_BY_STATUS[status] ?? 'error' });
      return;
    }
    res.status(status).json({ status: outcome.status });
  };
}
