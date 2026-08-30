import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { Provider } from '../providers/define.js';
import { hmac, type HmacProviderOptions } from '../providers/hmac.js';
import { stripe } from '../providers/stripe.js';

export class UsageError extends Error {}

/** Flags shared by both commands, in `parseArgs` option form. */
export const providerFlags = {
  provider: { type: 'string', default: 'stripe' },
  secret: { type: 'string', multiple: true },
  header: { type: 'string' },
  'timestamp-header': { type: 'string' },
  'no-timestamp': { type: 'boolean', default: false },
  prefix: { type: 'string' },
  algorithm: { type: 'string' },
  encoding: { type: 'string' },
  tolerance: { type: 'string' },
} as const;

export interface ProviderFlagValues {
  provider?: string;
  secret?: string[];
  header?: string;
  'timestamp-header'?: string;
  'no-timestamp'?: boolean;
  prefix?: string;
  algorithm?: string;
  encoding?: string;
  tolerance?: string;
}

export const PROVIDER_HELP = `
Provider flags:
  --provider <stripe|hmac>   Signature scheme (default stripe)
  --secret <value>           Signing secret; repeat for rotation, or set WEBHOOK_SECRET
  --header <name>            hmac: signature header (default X-Webhook-Signature)
  --timestamp-header <name>  hmac: timestamp header (default X-Webhook-Timestamp)
  --no-timestamp             hmac: scheme has no timestamp
  --prefix <text>            hmac: literal before the signature, e.g. sha256=
  --algorithm <sha256|sha512|sha1>
  --encoding <hex|base64>
`;

export function providerFromFlags(values: ProviderFlagValues): Provider {
  const fromEnv = process.env.WEBHOOK_SECRET;
  const secrets =
    values.secret && values.secret.length > 0 ? values.secret : fromEnv ? [fromEnv] : [];
  if (secrets.length === 0)
    throw new UsageError('a secret is required (--secret or WEBHOOK_SECRET)');
  const tolerance = values.tolerance === undefined ? undefined : Number(values.tolerance);
  if (tolerance !== undefined && !(Number.isFinite(tolerance) && tolerance >= 0)) {
    throw new UsageError('--tolerance must be a non-negative number of seconds');
  }

  switch (values.provider ?? 'stripe') {
    case 'stripe':
      return stripe({ secrets, ...(tolerance === undefined ? {} : { tolerance }) });
    case 'hmac': {
      const options: HmacProviderOptions = { secrets };
      if (values.header !== undefined) options.header = values.header;
      if (values['no-timestamp']) options.timestampHeader = false;
      else if (values['timestamp-header'] !== undefined) {
        options.timestampHeader = values['timestamp-header'];
      }
      if (values.prefix !== undefined) options.prefix = values.prefix;
      if (values.algorithm !== undefined) {
        if (!['sha256', 'sha512', 'sha1'].includes(values.algorithm)) {
          throw new UsageError(`unsupported --algorithm ${values.algorithm}`);
        }
        options.algorithm = values.algorithm as 'sha256' | 'sha512' | 'sha1';
      }
      if (values.encoding !== undefined) {
        if (values.encoding !== 'hex' && values.encoding !== 'base64') {
          throw new UsageError(`unsupported --encoding ${values.encoding}`);
        }
        options.encoding = values.encoding;
      }
      if (tolerance !== undefined) options.tolerance = tolerance;
      return hmac(options);
    }
    default:
      throw new UsageError(`unknown --provider ${String(values.provider)} (stripe or hmac)`);
  }
}

/** Unix seconds from `now`, an integer, or an ISO date. */
export function parseTimestamp(value: string | undefined): number {
  if (value === undefined || value === 'now') return Math.floor(Date.now() / 1000);
  if (/^\d+$/.test(value)) return Number(value);
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) throw new UsageError(`cannot parse --timestamp ${value}`);
  return Math.floor(ms / 1000);
}

/** Expand files and directories (one level, `.json` only) into `[name, bytes]` pairs. */
export function readEventFiles(paths: string[]): { name: string; body: Buffer }[] {
  const out: { name: string; body: Buffer }[] = [];
  for (const path of paths) {
    if (path === '-') {
      out.push({ name: 'stdin', body: readFileSync(0) });
      continue;
    }
    const stats = statSync(path, { throwIfNoEntry: false });
    if (stats === undefined) throw new UsageError(`no such file: ${path}`);
    if (stats.isDirectory()) {
      for (const entry of readdirSync(path).sort()) {
        if (entry.endsWith('.json'))
          out.push({ name: join(path, entry), body: readFileSync(join(path, entry)) });
      }
    } else {
      out.push({ name: path, body: readFileSync(path) });
    }
  }
  return out;
}

export interface SendResult {
  status: number;
  body: string;
}

export async function send(
  url: string,
  headers: Record<string, string>,
  body: Buffer,
  contentType: string,
): Promise<SendResult> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { ...headers, 'content-type': contentType },
    body,
  });
  return { status: response.status, body: (await response.text()).trim() };
}

export function fail(error: unknown): never {
  if (error instanceof UsageError) {
    process.stderr.write(`error: ${error.message}\n`);
    process.exit(2);
  }
  process.stderr.write(`error: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
}
