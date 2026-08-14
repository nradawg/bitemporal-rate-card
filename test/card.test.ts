import { describe, expect, it } from 'vitest';
import { BitemporalRateCard, RateCardError } from '../src/index.js';

const SKU = 'gpt-input-tokens';
const FEB = '2026-02-01T00:00:00Z';
const MAR = '2026-03-01T00:00:00Z';
const APR = '2026-04-01T00:00:00Z';
const JAN_15 = '2026-01-15T00:00:00Z';

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    if (error instanceof RateCardError) return error.code;
    throw error;
  }
  throw new Error('expected a RateCardError, but the call returned normally');
}

function baseCard(): BitemporalRateCard {
  const card = new BitemporalRateCard({ currency: 'USD' });
  card.schedule({
    sku: SKU,
    unitPrice: '15.00',
    per: 1_000_000,
    effectiveFrom: FEB,
    knownFrom: JAN_15,
  });
  return card;
}

describe('construction', () => {
  it('requires a three letter currency code', () => {
    expect(codeOf(() => new BitemporalRateCard({ currency: 'dollars' }))).toBe('badInput');
    expect(codeOf(() => new BitemporalRateCard({ currency: 'usd' }))).toBe('badInput');
    expect(new BitemporalRateCard({ currency: 'JPY', currencyExponent: 0 }).currencyExponent).toBe(0);
  });

  it('refuses an implausible currency exponent', () => {
    expect(codeOf(() => new BitemporalRateCard({ currency: 'USD', currencyExponent: 2.5 }))).toBe('badInput');
    expect(codeOf(() => new BitemporalRateCard({ currency: 'USD', currencyExponent: -1 }))).toBe('badInput');
  });

  it('refuses an unknown rounding mode', () => {
    expect(
      codeOf(() => new BitemporalRateCard({ currency: 'USD', rounding: 'bankers' as 'half-even' })),
    ).toBe('badInput');
  });

  it('defaults to USD cents rounded half to even', () => {
    const card = new BitemporalRateCard({ currency: 'USD' });
    expect(card.currencyExponent).toBe(2);
    expect(card.rounding).toBe('half-even');
  });
});

describe('resolution on two clocks', () => {
  it('returns the row in force on both axes', () => {
    const card = baseCard();
    const rate = card.resolve(SKU, { at: MAR, asOf: APR });
    expect(rate.unitPrice).toBe('15.00');
    expect(rate.per).toBe(1_000_000n);
    expect(rate.kind).toBe('schedule');
  });

  it('refuses to read the card without a knowledge clock', () => {
    const card = baseCard();
    expect(codeOf(() => card.resolve(SKU, { at: MAR } as { at: string; asOf: string }))).toBe('badInput');
    expect(() => card.resolve(SKU, { at: MAR } as { at: string; asOf: string })).toThrow(
      /re-run apart from a restatement/,
    );
  });

  it('reports a sku it has never held separately from one it did not know yet', () => {
    const card = baseCard();
    expect(codeOf(() => card.resolve('unmetered-thing', { at: MAR, asOf: APR }))).toBe('noRate');
    expect(() => card.resolve('unmetered-thing', { at: MAR, asOf: APR })).toThrow(/no rows at all/);
    expect(codeOf(() => card.resolve(SKU, { at: MAR, asOf: '2026-01-01T00:00:00Z' }))).toBe('noRate');
    expect(() => card.resolve(SKU, { at: MAR, asOf: '2026-01-01T00:00:00Z' })).toThrow(/knew nothing about/);
  });

  it('refuses to stretch the earliest rate backwards over earlier usage', () => {
    const card = baseCard();
    expect(codeOf(() => card.resolve(SKU, { at: '2026-01-20T00:00:00Z', asOf: APR }))).toBe('noRate');
    expect(() => card.resolve(SKU, { at: '2026-01-20T00:00:00Z', asOf: APR })).toThrow(/invent a price/);
  });

  it('treats both intervals as half open, so a boundary instant has exactly one price', () => {
    const card = baseCard();
    card.schedule({ sku: SKU, unitPrice: '12.00', per: 1_000_000, effectiveFrom: MAR, knownFrom: FEB });
    expect(card.resolve(SKU, { at: '2026-02-28T23:59:59Z', asOf: APR }).unitPrice).toBe('15.00');
    expect(card.resolve(SKU, { at: MAR, asOf: APR }).unitPrice).toBe('12.00');
    // The knowledge axis behaves the same way: the row is visible from the
    // instant it becomes known, not one millisecond later.
    expect(card.resolve(SKU, { at: MAR, asOf: FEB }).unitPrice).toBe('12.00');
    expect(card.resolve(SKU, { at: MAR, asOf: '2026-01-31T23:59:59Z' }).unitPrice).toBe('15.00');
  });

  it('rejects a sku that is not a non-empty string', () => {
    const card = baseCard();
    expect(codeOf(() => card.resolve('', { at: MAR, asOf: APR }))).toBe('badInput');
  });
});

describe('scheduling', () => {
  it('refuses a second row on the same effective date', () => {
    const card = baseCard();
    expect(
      codeOf(() =>
        card.schedule({ sku: SKU, unitPrice: '9.00', per: 1_000_000, effectiveFrom: FEB, knownFrom: FEB }),
      ),
    ).toBe('duplicateEffectiveDate');
  });

  it('refuses a knownFrom earlier than something the card already holds', () => {
    const card = baseCard();
    expect(
      codeOf(() =>
        card.schedule({
          sku: 'other',
          unitPrice: '1.00',
          effectiveFrom: MAR,
          knownFrom: '2026-01-01T00:00:00Z',
        }),
      ),
    ).toBe('nonMonotonicKnowledge');
    expect(() =>
      card.schedule({ sku: 'other', unitPrice: '1.00', effectiveFrom: MAR, knownFrom: '2026-01-01T00:00:00Z' }),
    ).toThrow(/never moves backwards/);
  });

  it('refuses a retroactive row until the caller says which edit it is', () => {
    const card = baseCard();
    const failure = codeOf(() =>
      card.schedule({ sku: SKU, unitPrice: '3.00', per: 1_000_000, effectiveFrom: MAR, knownFrom: APR }),
    );
    expect(failure).toBe('retroactiveSchedule');
    expect(() =>
      card.schedule({ sku: SKU, unitPrice: '3.00', per: 1_000_000, effectiveFrom: MAR, knownFrom: APR }),
    ).toThrow(/written identically whether it is a correction/);
  });

  it('allows a declared retroactive change while nothing has been billed', () => {
    const card = baseCard();
    const row = card.schedule({
      sku: SKU,
      unitPrice: '3.00',
      per: 1_000_000,
      effectiveFrom: MAR,
      knownFrom: APR,
      retroactive: true,
    });
    expect(row.kind).toBe('schedule');
    expect(card.resolve(SKU, { at: MAR, asOf: APR }).unitPrice).toBe('3.00');
    // And the row that was in force before it is still readable there.
    expect(card.resolve(SKU, { at: MAR, asOf: '2026-03-15T00:00:00Z' }).unitPrice).toBe('15.00');
  });

  it('refuses a negative price', () => {
    const card = baseCard();
    expect(
      codeOf(() => card.schedule({ sku: SKU, unitPrice: '-1.00', effectiveFrom: APR, knownFrom: APR })),
    ).toBe('badInput');
  });

  it('refuses a per of zero', () => {
    const card = baseCard();
    expect(
      codeOf(() => card.schedule({ sku: SKU, unitPrice: '1.00', per: 0, effectiveFrom: APR, knownFrom: APR })),
    ).toBe('badInput');
  });
});

describe('corrections supersede rather than replace', () => {
  it('leaves the wrong row readable at the knowledge instants where it was in force', () => {
    const card = baseCard();
    card.correct({
      sku: SKU,
      effectiveFrom: FEB,
      unitPrice: '18.00',
      per: 1_000_000,
      knownFrom: APR,
      note: 'typo, agreed rate was 18.00',
    });
    expect(card.resolve(SKU, { at: MAR, asOf: '2026-03-10T00:00:00Z' }).unitPrice).toBe('15.00');
    expect(card.resolve(SKU, { at: MAR, asOf: APR }).unitPrice).toBe('18.00');
    expect(card.assertions()).toHaveLength(2);
    const [first, second] = card.assertions();
    expect(first?.supersededAt).toBe(Date.UTC(2026, 3, 1));
    expect(first?.supersededBy).toBe(second?.id);
    expect(second?.kind).toBe('correction');
  });

  it('names the row it replaces exactly, and lists the alternatives when it misses', () => {
    const card = baseCard();
    const failure = codeOf(() =>
      card.correct({ sku: SKU, effectiveFrom: MAR, unitPrice: '18.00', per: 1_000_000, knownFrom: APR }),
    );
    expect(failure).toBe('unknownAssertion');
    expect(() =>
      card.correct({ sku: SKU, effectiveFrom: MAR, unitPrice: '18.00', per: 1_000_000, knownFrom: APR }),
    ).toThrow(/2026-02-01T00:00:00.000Z/);
  });

  it('refuses a correction that changes nothing', () => {
    const card = baseCard();
    expect(
      codeOf(() =>
        card.correct({ sku: SKU, effectiveFrom: FEB, unitPrice: '15.00', per: 1_000_000, knownFrom: APR }),
      ),
    ).toBe('badInput');
  });

  it('accepts a correction that only changes the divisor', () => {
    const card = baseCard();
    const result = card.correct({
      sku: SKU,
      effectiveFrom: FEB,
      unitPrice: '15.00',
      per: 1_000,
      knownFrom: APR,
    });
    expect(result.replacement.per).toBe(1_000n);
  });

  it('chains a second correction onto the replacement, not onto the original', () => {
    const card = baseCard();
    card.correct({ sku: SKU, effectiveFrom: FEB, unitPrice: '18.00', per: 1_000_000, knownFrom: APR });
    const second = card.correct({
      sku: SKU,
      effectiveFrom: FEB,
      unitPrice: '16.00',
      per: 1_000_000,
      knownFrom: '2026-04-05T00:00:00Z',
    });
    expect(second.superseded.id).toBe('rate-2');
    expect(card.assertions()[0]?.supersededBy).toBe('rate-2');
    // Three knowledge instants, three different answers to the same
    // question about the same usage.
    expect(card.resolve(SKU, { at: MAR, asOf: '2026-03-10T00:00:00Z' }).unitPrice).toBe('15.00');
    expect(card.resolve(SKU, { at: MAR, asOf: APR }).unitPrice).toBe('18.00');
    expect(card.resolve(SKU, { at: MAR, asOf: '2026-04-05T00:00:00Z' }).unitPrice).toBe('16.00');
  });
});

describe('revocation', () => {
  it('lets the previous step resume', () => {
    const card = baseCard();
    card.schedule({ sku: SKU, unitPrice: '12.00', per: 1_000_000, effectiveFrom: MAR, knownFrom: FEB });
    expect(card.resolve(SKU, { at: MAR, asOf: APR }).unitPrice).toBe('12.00');
    card.revoke({ sku: SKU, effectiveFrom: MAR, knownFrom: APR, note: 'entered against the wrong sku' });
    expect(card.resolve(SKU, { at: MAR, asOf: APR }).unitPrice).toBe('15.00');
    expect(card.resolve(SKU, { at: MAR, asOf: '2026-03-02T00:00:00Z' }).unitPrice).toBe('12.00');
  });

  it('leaves no price at all when there is nothing behind it', () => {
    const card = baseCard();
    card.revoke({ sku: SKU, effectiveFrom: FEB, knownFrom: APR });
    expect(codeOf(() => card.resolve(SKU, { at: MAR, asOf: APR }))).toBe('noRate');
    expect(card.resolve(SKU, { at: MAR, asOf: '2026-03-02T00:00:00Z' }).unitPrice).toBe('15.00');
  });

  it('refuses to revoke a row that is not in force', () => {
    const card = baseCard();
    expect(codeOf(() => card.revoke({ sku: SKU, effectiveFrom: MAR, knownFrom: APR }))).toBe(
      'unknownAssertion',
    );
  });
});

describe('timeline and audit trail', () => {
  it('reports the price staircase as it looked at one knowledge instant', () => {
    const card = baseCard();
    card.schedule({ sku: SKU, unitPrice: '12.00', per: 1_000_000, effectiveFrom: MAR, knownFrom: FEB });
    const steps = card.timeline(SKU, APR);
    expect(steps.map((step) => step.unitPrice)).toEqual(['15.00', '12.00']);
    expect(steps[0]?.effectiveTo).toBe(Date.UTC(2026, 2, 1));
    expect(steps[1]?.effectiveTo).toBeNull();
    expect(card.timeline(SKU, JAN_15).map((step) => step.unitPrice)).toEqual(['15.00']);
  });

  it('keeps every row ever recorded, superseded ones included', () => {
    const card = baseCard();
    card.correct({ sku: SKU, effectiveFrom: FEB, unitPrice: '18.00', per: 1_000_000, knownFrom: APR });
    card.revoke({ sku: SKU, effectiveFrom: FEB, knownFrom: '2026-04-02T00:00:00Z' });
    expect(card.assertions().map((row) => row.id)).toEqual(['rate-1', 'rate-2']);
    expect(card.latestKnowledge()).toBe(Date.UTC(2026, 3, 2));
    expect(card.latestKnowledgeFor(['nothing-here'])).toBeNull();
  });
});
