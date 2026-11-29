/**
 * @fileoverview Tests for normalizeAuthor — the empty result a quotes-only
 * author reduces to, and linear cost over caller-sized author text. Which
 * spellings become which AUTH phrase is tabled where the phrase is built, in the
 * EuropePmcService `built query` tests.
 * @module tests/services/europe-pmc/normalize-author.test
 */

import { describe, expect, it } from 'vitest';
import { normalizeAuthor } from '@/services/europe-pmc/normalize-author.js';

describe('normalizeAuthor', () => {
  it.each(['""', '" "', ' """ ', '"\n"'])(
    'reduces %j, which holds nothing besides double quotes, to an empty name',
    (author) => {
      expect(normalizeAuthor(author)).toBe('');
    },
  );

  it.each(['Doudna, J', '"Doudna"', 'Jennifer Doudna'])('keeps a name in %j', (author) => {
    expect(normalizeAuthor(author)).not.toBe('');
  });

  describe('runs in linear time', () => {
    /**
     * Thread CPU microseconds one call takes on `text`, the least of three
     * batches. A batch runs enough calls to cover `maxChars`, so a short call
     * that takes a few microseconds is timed above the timer's resolution.
     */
    function cpuMicros(text: string, maxChars: number): number {
      const calls = Math.max(1, Math.round(maxChars / text.length));
      let best = Number.POSITIVE_INFINITY;
      for (let run = 0; run < 3; run++) {
        const start = process.threadCpuUsage();
        for (let call = 0; call < calls; call++) normalizeAuthor(text);
        const spent = process.threadCpuUsage(start);
        best = Math.min(best, (spent.user + spent.system) / calls);
      }
      return best;
    }

    /** `head`, then the unit repeated to `chars` characters, then the tail. */
    const build = (head: string, unit: string, chars: number, tail: string) =>
      head + unit.repeat(Math.ceil(chars / unit.length)) + tail;

    /**
     * Bun's regex engine runs a long `(?:\p{L}\.)+` token in a mode about 28×
     * slower once it passes 160k characters, then grows linearly again; the
     * dotted-initials shapes keep their 64× span below that switch.
     */
    const BELOW_SWITCH = { base: 2_500, max: 160_000 };
    const FULL = { base: 5_000, max: 320_000 };

    it.each([
      ['a long digit run with no separator', '', '1', '', FULL],
      ['dotted initials failing at the end', 'Smith, ', 'A.', 'AB', BELOW_SWITCH],
      ['dotted initials ending in one match', 'Smith, ', 'A.', 'B', BELOW_SWITCH],
      ['dotted initials ending in a double dot', 'Smith, ', 'A.', '.', BELOW_SWITCH],
      ['a long given name failing at the end', 'Smith, ', 'a', '.', FULL],
      ['a long surname failing at the end', '', 'a', '!, A', FULL],
      ['single-letter initials throughout', 'Smith, ', 'A ', 'A', FULL],
      ['a trailing-dot form after a long surname', '', 'a', ' A.', FULL],
      ['a trailing dot with no whitespace', '', 'a', '.', FULL],
      ['double quotes throughout', '', '"', '', FULL],
      ['commas throughout', '', ',', '', FULL],
      ['a long line ending in a real break', 'Smith, ', '§1 x', '\ny', FULL],
      ['real breaks throughout', 'Smith, ', '  \r\n', '', FULL],
      ['real breaks before a trailing dot', 'Smith', '  \r\n', 'A.', FULL],
    ])(
      '%s: 64× span',
      (_shape, head, unit, tail, { base, max }) => {
        const time = (chars: number) => cpuMicros(build(head, unit, chars, tail), max);
        // Each size's bound is checked before the next size runs.
        for (let chars = base * 2; chars <= max; chars *= 2) {
          expect(time(chars)).toBeLessThan(250_000);
        }
        // The baseline is timed beside the full-span size in each pair, so both
        // run in the same core state; the least growth across pairs is kept.
        const growth: number[] = [];
        for (let pair = 0; pair < 3; pair++) {
          const baseline = Math.max(time(base), 1);
          growth.push(time(max) / baseline);
        }
        // Normalizing scales linearly with input size.
        expect(Math.min(...growth)).toBeLessThan(256);
      },
      0,
    );
  });
});
