import type { Server } from 'node:http';
import type { Express } from 'express';

export interface TestServer {
  url: string;
  close: () => Promise<void>;
}

/** Listen on an ephemeral port. Closing also drops keep-alive connections. */
export function startServer(app: Express): Promise<TestServer> {
  return new Promise((resolve, reject) => {
    const server: Server = app.listen(0, '127.0.0.1');
    server.once('error', reject);
    server.once('listening', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') {
        reject(new Error('unexpected server address'));
        return;
      }
      resolve({
        url: `http://127.0.0.1:${String(address.port)}`,
        close: () =>
          new Promise<void>((done, fail) => {
            server.closeAllConnections();
            server.close((err) => {
              if (err) fail(err);
              else done();
            });
          }),
      });
    });
  });
}

export interface PostOptions {
  headers?: Record<string, string>;
  body?: Buffer | string;
  /** Default `application/json`. `null` sends no Content-Type at all. */
  contentType?: string | null;
}

export interface PostResult {
  status: number;
  headers: Headers;
  text: string;
  json: unknown;
}

/**
 * POST exactly these bytes. `fetch` sends a Buffer body untouched, which is
 * the point: signature tests must control every byte on the wire.
 */
export async function post(url: string, options: PostOptions = {}): Promise<PostResult> {
  const headers: Record<string, string> = { ...options.headers };
  const contentType = options.contentType === undefined ? 'application/json' : options.contentType;
  if (contentType !== null) headers['content-type'] = contentType;
  const response = await fetch(url, {
    method: 'POST',
    headers,
    ...(options.body === undefined ? {} : { body: Buffer.from(options.body) }),
  });
  const text = await response.text();
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { status: response.status, headers: response.headers, text, json };
}
