export interface DedupeStore {
  /**
   * Atomically claim `key` for `ttlMs` milliseconds. Resolves `true` for the
   * first caller inside the window and `false` for everyone else, under any
   * concurrency. Must reject (throw) when the backend is unreachable rather
   * than guess.
   */
  claim: (key: string, ttlMs: number) => Promise<boolean>;
  /**
   * Drop a claim. Called when the hand-off fails after a successful claim so
   * the provider's retry of the same event is accepted instead of being seen
   * as a duplicate.
   */
  release: (key: string) => Promise<void>;
  close?: () => Promise<void>;
}

/** What the archive keeps: enough to replay the delivery byte for byte. */
export interface ArchivedEvent {
  provider: string;
  id: string;
  type: string | undefined;
  /** Unix seconds from the signature header, if any. */
  timestamp: number | undefined;
  /** Unix milliseconds when the receiver accepted it. */
  receivedAt: number;
  headers: Record<string, string>;
  body: Buffer;
}

export interface ArchiveListOptions {
  provider?: string;
  /** Only events received strictly after this Unix-millisecond instant. */
  after?: number;
  /** Maximum number of events, oldest first. Default 100. */
  limit?: number;
}

export interface ArchiveStore {
  /** Idempotent on `(provider, id)`: writing the same event twice keeps one record. */
  put: (event: ArchivedEvent) => Promise<void>;
  get: (provider: string, id: string) => Promise<ArchivedEvent | undefined>;
  list: (options?: ArchiveListOptions) => Promise<ArchivedEvent[]>;
  close?: () => Promise<void>;
}

export const DEFAULT_LIST_LIMIT = 100;

export function archiveKey(provider: string, id: string): string {
  return `${provider}:${id}`;
}
