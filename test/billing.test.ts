import { describe, expect, it } from 'vitest';
import {
  BitemporalRateCard,
  InvoiceLedger,
  RateCardError,
  formatMoney,
  priceUsage,
  type UsageRecord,
} from '../src/index.js';

const SKU = 'gpt-input-tokens';
const JAN_15 = '2026-01-15T00:00:00Z';
const FEB = '2026-02-01T00:00:00Z';
const MAR = '2026-03-01T00:00:00Z';
const MAR_15 = '2026-03-15T00:00:00Z';
const APR = '2026-04-01T00:00:00Z';
const APR_20 = '2026-04-20T00:00:00Z';

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    if (error instanceof RateCardError) return error.code;
    throw error;
  }
  throw new Error('expected a RateCardError, but the call returned normally');
}

const MARCH_USAGE: UsageRecord[] = [{ sku: SKU, quantity: 1_200_000_000, at: MAR_15, ref: 'march-tokens' }];

/** A card holding the agreed 15.00 per million, known since mid January. */
function agreedCard(): BitemporalRateCard {
  const card = new BitemporalRateCard({ currency: 'USD' });
  card.schedule({ sku: SKU, unitPrice: '15.00', per: 1_000_000, effectiveFrom: FEB, knownFrom: JAN_15 });
  return card;
}

function billedMarch(): { card: BitemporalRateCard; ledger: InvoiceLedger } {
  const card = agreedCard();
  const ledger = new InvoiceLedger(card);
  ledger.issue({
    invoiceId: '2026-03',
    periodStart: MAR,
    periodEnd: APR,
    usage: MARCH_USAGE,
    asOf: APR,
  });
  return { card, ledger };
}

describe('pricing usage', () => {
  it('prices March at the rate that was in force', () => {
    const result = priceUsage(agreedCard(), MARCH_USAGE, { asOf: APR });
    expect(formatMoney(result.total)).toBe('18000.00');
    expect(result.lines[0]?.assertionId).toBe('rate-1');
  });

  it('refuses to price without a knowledge clock', () => {
    expect(codeOf(() => priceUsage(agreedCard(), MARCH_USAGE, {} as { asOf: string }))).toBe('badInput');
  });

  it('rejects malformed usage records rather than dropping them', () => {
    const card = agreedCard();
    expect(codeOf(() => priceUsage(card, [null as unknown as UsageRecord], { asOf: APR }))).toBe('badInput');
    expect(
      codeOf(() => priceUsage(card, [{ sku: '', quantity: 1, at: MAR_15 }], { asOf: APR })),
    ).toBe('badInput');
    expect(codeOf(() => priceUsage(card, 'nope' as unknown as UsageRecord[], { asOf: APR }))).toBe('badInput');
  });

  it('sums rounded lines so that the printed lines add up to the total', () => {
    const card = new BitemporalRateCard({ currency: 'USD' });
    card.schedule({ sku: 'calls', unitPrice: '0.005', effectiveFrom: FEB, knownFrom: JAN_15 });
    const result = priceUsage(
      card,
      [
        { sku: 'calls', quantity: 1, at: MAR_15 },
        { sku: 'calls', quantity: 1, at: MAR_15 },
      ],
      { asOf: APR },
    );
    // Each line is half a cent and rounds to zero under half to even, so
    // the total is zero. Rounding the exact sum instead would print two
    // zero lines under a total of one cent.
    expect(result.lines.map((line) => formatMoney(line.amount))).toEqual(['0.00', '0.00']);
    expect(formatMoney(result.total)).toBe('0.00');
  });
});

describe('the naive single axis resolver', () => {
  it('reprices a closed period and nothing notices', () => {
    // The obvious implementation: rows with one date each, take the latest
    // one that started on or before the usage instant.
    const rows = [{ effectiveFrom: Date.parse(FEB), unitPricePerMillion: 15 }];
    const naive = (at: string): number => {
      const when = Date.parse(at);
      let best = rows[0]!;
      for (const row of rows) if (row.effectiveFrom <= when && row.effectiveFrom >= best.effectiveFrom) best = row;
      return (1_200_000_000 / 1_000_000) * best.unitPricePerMillion;
    };

    expect(naive(MAR_15)).toBe(18_000);

    // On 20 April somebody appends a cut with its effective date mis-set
    // to 1 March. Nothing in the row says whether this is a correction or
    // a change, and the resolver has nowhere to record that it arrived
    // after the invoice went out.
    rows.push({ effectiveFrom: Date.parse(MAR), unitPricePerMillion: 3 });
    expect(naive(MAR_15)).toBe(3_600);
    // 14,400 dollars of credit memo, produced by code that never failed.

    // The same append against this library is refused, by name.
    const { card } = billedMarch();
    const failure = codeOf(() =>
      card.schedule({
        sku: SKU,
        unitPrice: '3.00',
        per: 1_000_000,
        effectiveFrom: MAR,
        knownFrom: APR_20,
        retroactive: true,
      }),
    );
    expect(failure).toBe('sealedPeriod');
    expect(() =>
      card.schedule({
        sku: SKU,
        unitPrice: '3.00',
        per: 1_000_000,
        effectiveFrom: MAR,
        knownFrom: APR_20,
        retroactive: true,
      }),
    ).toThrow(/"2026-03"/);
  });

  it('refuses the same append even without the retroactive flag, for a different reason', () => {
    const { card } = billedMarch();
    expect(
      codeOf(() =>
        card.schedule({ sku: SKU, unitPrice: '3.00', per: 1_000_000, effectiveFrom: MAR, knownFrom: APR_20 }),
      ),
    ).toBe('retroactiveSchedule');
  });

  it('refuses a row dated before the period whose span runs through it', () => {
    // 15 February is nowhere near March, but with no later step the row it
    // creates governs March too.
    const { card } = billedMarch();
    expect(
      codeOf(() =>
        card.schedule({
          sku: SKU,
          unitPrice: '3.00',
          per: 1_000_000,
          effectiveFrom: '2026-02-15T00:00:00Z',
          knownFrom: APR_20,
          retroactive: true,
        }),
      ),
    ).toBe('sealedPeriod');
  });

  it('allows a forward dated change, which is what a real price cut is', () => {
    const { card, ledger } = billedMarch();
    card.schedule({ sku: SKU, unitPrice: '3.00', per: 1_000_000, effectiveFrom: '2026-05-01T00:00:00Z', knownFrom: APR_20 });
    expect(formatMoney(ledger.wouldHaveBilled('2026-03').total)).toBe('18000.00');
    expect(formatMoney(ledger.restate('2026-03', { asOf: APR_20 }).delta)).toBe('0.00');
    expect(ledger.staleInvoices(APR_20)).toEqual([]);
  });

  it('does not seal a sku that had no usage in the period', () => {
    const { card } = billedMarch();
    card.schedule({ sku: 'embeddings', unitPrice: '0.10', per: 1_000_000, effectiveFrom: FEB, knownFrom: APR_20, retroactive: true });
    expect(card.resolve('embeddings', { at: MAR_15, asOf: APR_20 }).unitPrice).toBe('0.10');
  });
});

describe('issuing', () => {
  it('records the knowledge instant and seals the period', () => {
    const { card, ledger } = billedMarch();
    const invoice = ledger.invoice('2026-03');
    expect(formatMoney(invoice.total)).toBe('18000.00');
    expect(invoice.issuedAsOf).toBe(Date.UTC(2026, 3, 1));
    expect(card.seals()).toHaveLength(1);
    expect(card.seals()[0]?.skus).toEqual([SKU]);
  });

  it('refuses a second invoice under the same id', () => {
    const { ledger } = billedMarch();
    expect(
      codeOf(() =>
        ledger.issue({ invoiceId: '2026-03', periodStart: MAR, periodEnd: APR, usage: MARCH_USAGE, asOf: APR }),
      ),
    ).toBe('duplicateInvoice');
  });

  it('refuses usage from outside the period it claims to cover', () => {
    const ledger = new InvoiceLedger(agreedCard());
    expect(
      codeOf(() =>
        ledger.issue({
          invoiceId: '2026-03',
          periodStart: MAR,
          periodEnd: APR,
          usage: [{ sku: SKU, quantity: 10, at: APR }],
          asOf: APR,
        }),
      ),
    ).toBe('badInput');
  });

  it('refuses an empty or reversed period', () => {
    const ledger = new InvoiceLedger(agreedCard());
    expect(
      codeOf(() =>
        ledger.issue({ invoiceId: 'x', periodStart: APR, periodEnd: MAR, usage: MARCH_USAGE, asOf: APR }),
      ),
    ).toBe('badInput');
  });

  it('refuses an invoice with no usage, because it would seal nothing', () => {
    const ledger = new InvoiceLedger(agreedCard());
    expect(
      codeOf(() => ledger.issue({ invoiceId: 'x', periodStart: MAR, periodEnd: APR, usage: [], asOf: APR })),
    ).toBe('badInput');
  });

  it('refuses to bill from a view older than facts the card already holds', () => {
    const card = agreedCard();
    card.correct({ sku: SKU, effectiveFrom: FEB, unitPrice: '18.00', per: 1_000_000, knownFrom: APR_20 });
    const ledger = new InvoiceLedger(card);
    expect(
      codeOf(() =>
        ledger.issue({ invoiceId: '2026-03', periodStart: MAR, periodEnd: APR, usage: MARCH_USAGE, asOf: APR }),
      ),
    ).toBe('staleKnowledge');
  });

  it('needs the card the invoices will be priced against', () => {
    expect(codeOf(() => new InvoiceLedger({} as BitemporalRateCard))).toBe('badInput');
  });

  it('names the invoices it does hold when asked for one it does not', () => {
    const { ledger } = billedMarch();
    expect(codeOf(() => ledger.invoice('2026-04'))).toBe('unknownInvoice');
    expect(() => ledger.invoice('2026-04')).toThrow(/"2026-03"/);
    expect(ledger.invoiceIds()).toEqual(['2026-03']);
  });
});

describe('what would we have billed', () => {
  it('reproduces the invoiced figure after a correction moves the current price', () => {
    const { card, ledger } = billedMarch();
    card.correct({ sku: SKU, effectiveFrom: FEB, unitPrice: '3.00', per: 1_000_000, knownFrom: APR_20 });
    expect(formatMoney(ledger.wouldHaveBilled('2026-03').total)).toBe('18000.00');
    expect(formatMoney(priceUsage(card, MARCH_USAGE, { asOf: APR_20 }).total)).toBe('3600.00');
  });

  it('is the question a single axis cannot answer', () => {
    const { card, ledger } = billedMarch();
    card.correct({ sku: SKU, effectiveFrom: FEB, unitPrice: '3.00', per: 1_000_000, knownFrom: APR_20 });
    const asIssued = ledger.wouldHaveBilled('2026-03');
    const asNow = priceUsage(card, MARCH_USAGE, { asOf: APR_20 });
    expect(asIssued.lines[0]?.assertionId).toBe('rate-1');
    expect(asNow.lines[0]?.assertionId).toBe('rate-2');
    expect(asIssued.total.minorUnits - asNow.total.minorUnits).toBe(1_440_000n);
  });

  it('refuses an unknown invoice', () => {
    const { ledger } = billedMarch();
    expect(codeOf(() => ledger.wouldHaveBilled('nope'))).toBe('unknownInvoice');
  });
});

describe('restatement', () => {
  it('reports a correction that lowers the price as an explicit credit', () => {
    const { card, ledger } = billedMarch();
    const correction = card.correct({
      sku: SKU,
      effectiveFrom: FEB,
      unitPrice: '3.00',
      per: 1_000_000,
      knownFrom: APR_20,
      note: 'contract amendment backdated by legal',
    });
    expect(correction.affectedInvoices).toEqual(['2026-03']);

    const restatement = ledger.restate('2026-03', { asOf: APR_20 });
    expect(formatMoney(restatement.originalTotal)).toBe('18000.00');
    expect(formatMoney(restatement.restatedTotal)).toBe('3600.00');
    expect(formatMoney(restatement.delta)).toBe('-14400.00');
    expect(restatement.outcome).toBe('credit');
    expect(restatement.changedLines).toHaveLength(1);
    expect(restatement.changedLines[0]?.reason).toBe('correction');
    expect(restatement.changedLines[0]?.fromUnitPrice).toBe('15.00');
    expect(restatement.changedLines[0]?.toUnitPrice).toBe('3.00');
  });

  it('reports a typo fix in the other direction as an additional charge', () => {
    // The rate was entered as 1.50 when the contract said 15.00. March was
    // invoiced at 1,800.00 on 1 April and the typo was found on 3 April.
    const card = new BitemporalRateCard({ currency: 'USD' });
    card.schedule({ sku: SKU, unitPrice: '1.50', per: 1_000_000, effectiveFrom: FEB, knownFrom: JAN_15 });
    const ledger = new InvoiceLedger(card);
    const invoice = ledger.issue({
      invoiceId: '2026-03',
      periodStart: MAR,
      periodEnd: APR,
      usage: MARCH_USAGE,
      asOf: APR,
    });
    expect(formatMoney(invoice.total)).toBe('1800.00');

    card.correct({
      sku: SKU,
      effectiveFrom: FEB,
      unitPrice: '15.00',
      per: 1_000_000,
      knownFrom: '2026-04-03T00:00:00Z',
    });
    const restatement = ledger.restate('2026-03', { asOf: '2026-04-03T00:00:00Z' });
    expect(formatMoney(restatement.delta)).toBe('16200.00');
    expect(restatement.outcome).toBe('additional-charge');
    // And the number that actually went out is still recoverable.
    expect(formatMoney(ledger.wouldHaveBilled('2026-03').total)).toBe('1800.00');
  });

  it('reports no change when nothing relevant moved', () => {
    const { ledger } = billedMarch();
    const restatement = ledger.restate('2026-03', { asOf: APR_20 });
    expect(restatement.outcome).toBe('unchanged');
    expect(restatement.changedLines).toEqual([]);
    expect(formatMoney(restatement.delta)).toBe('0.00');
  });

  it('refuses to restate against a knowledge instant before the invoice was issued', () => {
    const { ledger } = billedMarch();
    expect(codeOf(() => ledger.restate('2026-03', { asOf: MAR_15 }))).toBe('badInput');
    expect(() => ledger.restate('2026-03', { asOf: MAR_15 })).toThrow(/wouldHaveBilled/);
  });

  it('requires a knowledge instant rather than defaulting to now', () => {
    const { ledger } = billedMarch();
    expect(codeOf(() => ledger.restate('2026-03', {} as { asOf: string }))).toBe('badInput');
  });

  it('refuses to invent a price when the rate an invoice used has been revoked', () => {
    const { card, ledger } = billedMarch();
    const revocation = card.revoke({ sku: SKU, effectiveFrom: FEB, knownFrom: APR_20 });
    expect(revocation.affectedInvoices).toEqual(['2026-03']);
    expect(codeOf(() => ledger.restate('2026-03', { asOf: APR_20 }))).toBe('noRate');
    expect(() => ledger.restate('2026-03', { asOf: APR_20 })).toThrow(/will not fall back to zero/);
    // The invoice that was sent is still reproducible.
    expect(formatMoney(ledger.wouldHaveBilled('2026-03').total)).toBe('18000.00');
  });

  it('restates only the lines whose rate actually moved', () => {
    const card = agreedCard();
    card.schedule({ sku: 'embeddings', unitPrice: '0.10', per: 1_000_000, effectiveFrom: FEB, knownFrom: JAN_15 });
    const ledger = new InvoiceLedger(card);
    ledger.issue({
      invoiceId: '2026-03',
      periodStart: MAR,
      periodEnd: APR,
      usage: [
        { sku: SKU, quantity: 1_200_000_000, at: MAR_15 },
        { sku: 'embeddings', quantity: 500_000_000, at: MAR_15 },
      ],
      asOf: APR,
    });
    card.correct({ sku: SKU, effectiveFrom: FEB, unitPrice: '12.00', per: 1_000_000, knownFrom: APR_20 });
    const restatement = ledger.restate('2026-03', { asOf: APR_20 });
    expect(restatement.changedLines).toHaveLength(1);
    expect(restatement.changedLines[0]?.sku).toBe(SKU);
    expect(formatMoney(restatement.delta)).toBe('-3600.00');
  });
});

describe('stale invoices', () => {
  it('lists an invoice whose usage now resolves to a different row', () => {
    const { card, ledger } = billedMarch();
    expect(ledger.staleInvoices(APR)).toEqual([]);
    card.correct({ sku: SKU, effectiveFrom: FEB, unitPrice: '12.00', per: 1_000_000, knownFrom: APR_20 });
    expect(ledger.staleInvoices(APR_20)).toEqual(['2026-03']);
    // Asked as of the day it was issued, it is not stale, because nothing
    // known then had moved.
    expect(ledger.staleInvoices(APR)).toEqual([]);
  });

  it('counts an invoice whose rate has vanished entirely', () => {
    const { card, ledger } = billedMarch();
    card.revoke({ sku: SKU, effectiveFrom: FEB, knownFrom: APR_20 });
    expect(ledger.staleInvoices(APR_20)).toEqual(['2026-03']);
  });

  it('ignores invoices issued after the knowledge instant asked about', () => {
    const { ledger } = billedMarch();
    expect(ledger.staleInvoices(MAR_15)).toEqual([]);
  });
});

describe('currencies other than dollars', () => {
  it('prices a zero exponent currency in whole units', () => {
    const card = new BitemporalRateCard({ currency: 'JPY', currencyExponent: 0 });
    card.schedule({ sku: 'seats', unitPrice: '1980', effectiveFrom: FEB, knownFrom: JAN_15 });
    const ledger = new InvoiceLedger(card);
    const invoice = ledger.issue({
      invoiceId: '2026-03',
      periodStart: MAR,
      periodEnd: APR,
      usage: [{ sku: 'seats', quantity: 7, at: MAR_15 }],
      asOf: APR,
    });
    expect(formatMoney(invoice.total)).toBe('13860');
    expect(invoice.total.currency).toBe('JPY');
  });

  it('honours the rounding mode the card was built with', () => {
    const half = (mode: 'half-even' | 'half-up' | 'down'): string => {
      const card = new BitemporalRateCard({ currency: 'USD', rounding: mode });
      card.schedule({ sku: 'calls', unitPrice: '0.015', effectiveFrom: FEB, knownFrom: JAN_15 });
      return formatMoney(priceUsage(card, [{ sku: 'calls', quantity: 1, at: MAR_15 }], { asOf: APR }).total);
    };
    expect(half('half-even')).toBe('0.02');
    expect(half('half-up')).toBe('0.02');
    expect(half('down')).toBe('0.01');
  });
});
