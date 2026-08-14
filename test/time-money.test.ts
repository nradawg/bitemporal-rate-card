import { describe, expect, it } from 'vitest';
import {
  RateCardError,
  addMoney,
  costOf,
  divideRounded,
  formatMoney,
  parseDecimal,
  subtractMoney,
  toInstant,
  toWholeUnits,
  zeroMoney,
} from '../src/index.js';

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    if (error instanceof RateCardError) return error.code;
    throw error;
  }
  throw new Error('expected a RateCardError, but the call returned normally');
}

describe('instants', () => {
  it('accepts an ISO timestamp with an explicit offset', () => {
    expect(toInstant('2026-03-01T00:00:00Z', 'at')).toBe(Date.UTC(2026, 2, 1));
    expect(toInstant('2026-03-01T00:00:00-05:00', 'at')).toBe(Date.UTC(2026, 2, 1, 5));
  });

  it('accepts a bare date as UTC midnight', () => {
    expect(toInstant('2026-03-01', 'at')).toBe(Date.UTC(2026, 2, 1));
  });

  it('refuses a date-time with no zone, because the same string means different instants on different machines', () => {
    expect(codeOf(() => toInstant('2026-03-01T00:00:00', 'at'))).toBe('badInput');
    expect(() => toInstant('2026-03-01T00:00:00', 'periodStart')).toThrow(/local zone/);
  });

  it('refuses a shaped but impossible date rather than rolling it over', () => {
    expect(codeOf(() => toInstant('2026-13-01', 'at'))).toBe('badInput');
  });

  it('refuses an Invalid Date', () => {
    expect(codeOf(() => toInstant(new Date('nonsense'), 'at'))).toBe('badInput');
  });

  it('accepts a valid Date', () => {
    expect(toInstant(new Date(Date.UTC(2026, 2, 1)), 'at')).toBe(Date.UTC(2026, 2, 1));
  });

  it('refuses epoch seconds passed where milliseconds belong', () => {
    // 1772323200 seconds is 2026-03-01. Read as milliseconds it is 1970,
    // where a rate row would cover every usage instant ever recorded.
    expect(codeOf(() => toInstant(1_772_323_200, 'effectiveFrom'))).toBe('badInput');
    expect(toInstant(1_772_323_200_000, 'effectiveFrom')).toBe(1_772_323_200_000);
  });

  it('refuses fractional milliseconds and non-finite numbers', () => {
    expect(codeOf(() => toInstant(1_772_323_200_000.5, 'at'))).toBe('badInput');
    expect(codeOf(() => toInstant(Number.NaN, 'at'))).toBe('badInput');
    expect(codeOf(() => toInstant(Number.POSITIVE_INFINITY, 'at'))).toBe('badInput');
  });

  it('refuses a type that is not a timestamp at all', () => {
    expect(codeOf(() => toInstant(null as unknown as string, 'at'))).toBe('badInput');
    expect(codeOf(() => toInstant({} as unknown as string, 'at'))).toBe('badInput');
  });
});

describe('decimal prices', () => {
  it('parses a decimal string into exact integer digits and a scale', () => {
    expect(parseDecimal('15.00', 'unitPrice')).toEqual({ digits: 1500n, scale: 2 });
    expect(parseDecimal('0.000015', 'unitPrice')).toEqual({ digits: 15n, scale: 6 });
    expect(parseDecimal('7', 'unitPrice')).toEqual({ digits: 7n, scale: 0 });
  });

  it('refuses a number, because binary floating point cannot hold most prices', () => {
    expect(codeOf(() => parseDecimal(15.0 as unknown as string, 'unitPrice'))).toBe('badInput');
    expect(() => parseDecimal(0.07 as unknown as string, 'unitPrice')).toThrow(/0\.07 is really/);
  });

  it('refuses exponent notation, separators, and trailing dots', () => {
    for (const bad of ['1.5e-3', '1,500.00', '$15.00', '15.', '', '  15.00 ']) {
      expect(codeOf(() => parseDecimal(bad, 'unitPrice'))).toBe('badInput');
    }
  });

  it('refuses more fractional digits than it will hold exactly', () => {
    expect(parseDecimal('0.000000000001', 'unitPrice').scale).toBe(12);
    expect(codeOf(() => parseDecimal('0.0000000000001', 'unitPrice'))).toBe('badInput');
  });
});

describe('rounding', () => {
  it('rounds halves to even by default', () => {
    expect(divideRounded(5n, 2n, 'half-even')).toBe(2n);
    expect(divideRounded(7n, 2n, 'half-even')).toBe(4n);
    expect(divideRounded(-5n, 2n, 'half-even')).toBe(-2n);
  });

  it('rounds halves away from zero under half-up', () => {
    expect(divideRounded(5n, 2n, 'half-up')).toBe(3n);
    expect(divideRounded(-5n, 2n, 'half-up')).toBe(-3n);
  });

  it('truncates toward zero under down', () => {
    expect(divideRounded(9n, 2n, 'down')).toBe(4n);
    expect(divideRounded(-9n, 2n, 'down')).toBe(-4n);
  });

  it('does not drift over a long run of ties, which half-up does', () => {
    let even = 0n;
    let up = 0n;
    for (let i = 1; i <= 100; i += 1) {
      const numerator = BigInt(i) * 2n + 1n;
      even += divideRounded(numerator, 2n, 'half-even');
      up += divideRounded(numerator, 2n, 'half-up');
    }
    expect(up - even).toBe(50n);
  });

  it('treats division by zero as a broken invariant, not bad input', () => {
    expect(codeOf(() => divideRounded(1n, 0n, 'half-even'))).toBe('invariant');
  });
});

describe('costing', () => {
  it('prices 1.2 billion units at 15.00 per million as 18000.00 exactly', () => {
    const amount = costOf(1_200_000_000n, parseDecimal('15.00', 'p'), 1_000_000n, 'USD', 2, 'half-even');
    expect(amount.minorUnits).toBe(1_800_000n);
    expect(formatMoney(amount)).toBe('18000.00');
  });

  it('does not lose the rate by rounding the per-unit price first', () => {
    // 15.00 per 1,000,000 is 0.000015 per unit, which is zero cents. Any
    // implementation that rounds the unit price to currency precision
    // before multiplying bills this line at nothing.
    const amount = costOf(1n, parseDecimal('15.00', 'p'), 1_000_000n, 'USD', 2, 'half-even');
    expect(amount.minorUnits).toBe(0n);
    const many = costOf(66_667n, parseDecimal('15.00', 'p'), 1_000_000n, 'USD', 2, 'half-even');
    expect(formatMoney(many)).toBe('1.00');
  });

  it('stays exact past the range where a double can count by one', () => {
    const huge = 9_007_199_254_740_993n; // Number.MAX_SAFE_INTEGER + 2
    const amount = costOf(huge, parseDecimal('1.00', 'p'), 1n, 'USD', 2, 'half-even');
    expect(amount.minorUnits).toBe(huge * 100n);
  });

  it('formats a zero-exponent currency without a decimal point', () => {
    const yen = costOf(3n, parseDecimal('150', 'p'), 1n, 'JPY', 0, 'half-even');
    expect(formatMoney(yen)).toBe('450');
  });

  it('formats negative amounts with the sign outside the digits', () => {
    const credit = subtractMoney(zeroMoney('USD', 2), { currency: 'USD', exponent: 2, minorUnits: 1_440_000n });
    expect(formatMoney(credit)).toBe('-14400.00');
  });

  it('refuses to add amounts in different currencies', () => {
    expect(codeOf(() => addMoney(zeroMoney('USD', 2), zeroMoney('EUR', 2)))).toBe('badInput');
  });
});

describe('quantities', () => {
  it('accepts whole numbers and bigints', () => {
    expect(toWholeUnits(5, 'quantity', true)).toBe(5n);
    expect(toWholeUnits(5n, 'quantity', true)).toBe(5n);
    expect(toWholeUnits(0, 'quantity', true)).toBe(0n);
  });

  it('refuses fractional quantities rather than choosing a rounding', () => {
    expect(codeOf(() => toWholeUnits(1.5, 'quantity', true))).toBe('badInput');
    expect(() => toWholeUnits(1.5, 'quantity', true)).toThrow(/smaller unit/);
  });

  it('refuses numbers past the safe integer range', () => {
    expect(codeOf(() => toWholeUnits(Number.MAX_SAFE_INTEGER + 2, 'quantity', true))).toBe('badInput');
  });

  it('refuses negative quantities and zero divisors', () => {
    expect(codeOf(() => toWholeUnits(-1, 'quantity', true))).toBe('badInput');
    expect(codeOf(() => toWholeUnits(0, 'per', false))).toBe('badInput');
  });
});
