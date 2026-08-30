import { describe, expect, it } from 'vitest';
import { anyMatch, safeEqual } from '../../src/core/timing-safe.js';

describe('safeEqual', () => {
  it('is true only for identical bytes', () => {
    expect(safeEqual(Buffer.from('abc'), Buffer.from('abc'))).toBe(true);
    expect(safeEqual(Buffer.from('abc'), Buffer.from('abd'))).toBe(false);
  });

  it('treats a length mismatch as a mismatch instead of throwing', () => {
    expect(safeEqual(Buffer.from('abc'), Buffer.from('abcd'))).toBe(false);
    expect(safeEqual(Buffer.alloc(0), Buffer.from('a'))).toBe(false);
  });
});

describe('anyMatch', () => {
  it('matches across every expected/provided pair', () => {
    const a = Buffer.from('a');
    const b = Buffer.from('b');
    const c = Buffer.from('c');
    expect(anyMatch([a, b], [c, b])).toBe(true);
    expect(anyMatch([a, b], [c])).toBe(false);
    expect(anyMatch([], [a])).toBe(false);
    expect(anyMatch([a], [])).toBe(false);
  });
});
