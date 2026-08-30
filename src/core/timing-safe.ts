import { timingSafeEqual } from 'node:crypto';

/**
 * Constant-time comparison of two buffers. A length mismatch returns early:
 * the length of a MAC is public (it is fixed by the algorithm), so this leaks
 * nothing about the secret, and `timingSafeEqual` throws on unequal lengths.
 */
export function safeEqual(expected: Buffer, provided: Buffer): boolean {
  if (expected.length !== provided.length) return false;
  return timingSafeEqual(expected, provided);
}

/**
 * True when any provided signature matches any expected one. Every pair is
 * compared even after a match is found so the number of comparisons does not
 * depend on which secret (rotation) or which signature matched.
 */
export function anyMatch(expected: readonly Buffer[], provided: readonly Buffer[]): boolean {
  let matched = false;
  for (const e of expected) {
    for (const p of provided) {
      if (safeEqual(e, p)) matched = true;
    }
  }
  return matched;
}
