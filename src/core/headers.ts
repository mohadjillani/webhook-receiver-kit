/** Incoming headers as Node exposes them: lowercase keys, repeated headers joined or arrayed. */
export type WebhookHeaders = Record<string, string | string[] | undefined>;

/**
 * Case-insensitive header lookup. Node lowercases incoming header names, but
 * callers building deliveries by hand (tests, the CLI) may not.
 */
export function getHeader(headers: WebhookHeaders, name: string): string | undefined {
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== wanted || value === undefined) continue;
    return Array.isArray(value) ? value.join(', ') : value;
  }
  return undefined;
}
