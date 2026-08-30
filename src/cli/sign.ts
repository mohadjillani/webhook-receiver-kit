import { parseArgs } from 'node:util';
import {
  fail,
  parseTimestamp,
  PROVIDER_HELP,
  providerFlags,
  providerFromFlags,
  readEventFiles,
  send,
  UsageError,
} from './common.js';

const HELP = `webhook-sign - craft a signed webhook delivery

Usage:
  webhook-sign [flags] <event.json | ->

Prints the signature headers for the file's exact bytes. With --url the
delivery is sent and the response printed instead.

Flags:
  --url <http://...>         Send the delivery and print "<status> <body>"
  --timestamp <now|unix|iso> Signing time (default now)
  --secret-index <n>         Sign with the n-th configured secret (default 0)
  --content-type <type>      Default application/json
  --format <headers|curl>    Output format without --url (default headers)
  -h, --help
${PROVIDER_HELP}`;

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    options: {
      ...providerFlags,
      url: { type: 'string' },
      timestamp: { type: 'string' },
      'secret-index': { type: 'string', default: '0' },
      'content-type': { type: 'string', default: 'application/json' },
      format: { type: 'string', default: 'headers' },
      help: { type: 'boolean', short: 'h', default: false },
    },
    allowPositionals: true,
  });
  if (values.help) {
    process.stdout.write(HELP);
    return;
  }
  if (positionals.length !== 1) throw new UsageError('exactly one event file is required');

  const provider = providerFromFlags(values);
  const [file] = readEventFiles(positionals);
  if (file === undefined) throw new UsageError('no event file');
  const index = Number(values['secret-index']);
  const secret = provider.secrets[index];
  if (secret === undefined) throw new UsageError(`--secret-index ${String(index)} is out of range`);
  const headers = provider.sign(file.body, { secret, timestamp: parseTimestamp(values.timestamp) });
  const contentType = values['content-type'];

  if (values.url === undefined) {
    if (values.format === 'curl') {
      const flags = Object.entries({ ...headers, 'Content-Type': contentType })
        .map(([k, v]) => `-H '${k}: ${v}'`)
        .join(' ');
      process.stdout.write(`curl -X POST ${flags} --data-binary @${file.name} <url>\n`);
    } else if (values.format === 'headers') {
      for (const [k, v] of Object.entries(headers)) process.stdout.write(`${k}: ${v}\n`);
      process.stdout.write(`Content-Type: ${contentType}\n`);
    } else {
      throw new UsageError(`unknown --format ${values.format}`);
    }
    return;
  }

  const result = await send(values.url, headers, file.body, contentType);
  process.stdout.write(`${String(result.status)} ${result.body}\n`);
  if (result.status < 200 || result.status >= 300) process.exitCode = 1;
}

main().catch(fail);
