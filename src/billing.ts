import { BitemporalRateCard, AssertionKind } from './card.js';
import { RateCardError } from './errors.js';
import { Money, addMoney, costOf, formatMoney, subtractMoney, toWholeUnits, zeroMoney } from './money.js';
import { Instant, InstantInput, formatInstant, toInstant } from './time.js';

export interface UsageRecord {
  sku: string;
  /** Whole units. See `toWholeUnits` for why fractions are refused. */
  quantity: number | bigint;
  /** The instant the usage happened. This is the usage clock. */
  at: InstantInput;
  /** Anything the caller wants carried onto the line, such as a request id. */
  ref?: string;
}

interface NormalizedUsage {
  sku: string;
  quantity: bigint;
  at: Instant;
  ref: string | null;
}

export interface PricedLine {
  readonly sku: string;
  readonly quantity: bigint;
  readonly at: Instant;
  readonly ref: string | null;
  readonly assertionId: string;
  readonly unitPrice: string;
  readonly per: bigint;
  readonly effectiveFrom: Instant;
  readonly kind: AssertionKind;
  readonly amount: Money;
}

export interface PricingResult {
  readonly asOf: Instant;
  readonly lines: readonly PricedLine[];
  readonly total: Money;
}

function normalize(records: readonly UsageRecord[]): NormalizedUsage[] {
  if (!Array.isArray(records)) {
    throw new RateCardError(
      'Usage must be an array of records. A single record passed on its own is silently iterable as its own properties in some code paths, which prices nothing and totals zero.',
      'badInput',
    );
  }
  return records.map((record, index) => {
    if (record === null || typeof record !== 'object') {
      throw new RateCardError(
        `Usage record at index ${index} is ${record === null ? 'null' : typeof record}, but every record must be an object with a sku, a quantity, and an instant.`,
        'badInput',
        { index },
      );
    }
    if (typeof record.sku !== 'string' || record.sku.length === 0) {
      throw new RateCardError(
        `Usage record at index ${index} has no sku. Without one the record cannot be matched to a price, and dropping it would quietly shrink the bill by however much that usage was worth.`,
        'badInput',
        { index },
      );
    }
    return {
      sku: record.sku,
      quantity: toWholeUnits(record.quantity, `quantity on usage record at index ${index}`, true),
      at: toInstant(record.at, `at on usage record at index ${index}`),
      ref: record.ref ?? null,
    };
  });
}

function priceNormalized(
  card: BitemporalRateCard,
  usage: readonly NormalizedUsage[],
  asOf: Instant,
): PricingResult {
  const lines: PricedLine[] = [];
  let total = zeroMoney(card.currency, card.currencyExponent);
  for (const record of usage) {
    const rate = card.resolve(record.sku, { at: record.at, asOf });
    // Rounded here, per line, and the rounded lines are summed. Rounding
    // the exact total instead would produce an invoice whose printed lines
    // do not add up to the figure at the bottom, which is the first thing
    // anyone checking a bill notices.
    const amount = costOf(
      record.quantity,
      rate.price,
      rate.per,
      card.currency,
      card.currencyExponent,
      card.rounding,
    );
    lines.push({
      sku: record.sku,
      quantity: record.quantity,
      at: record.at,
      ref: record.ref,
      assertionId: rate.assertionId,
      unitPrice: rate.unitPrice,
      per: rate.per,
      effectiveFrom: rate.effectiveFrom,
      kind: rate.kind,
      amount,
    });
    total = addMoney(total, amount);
  }
  return { asOf, lines, total };
}

/**
 * Prices usage against the card as it stood at one knowledge instant.
 *
 * `asOf` is required for the same reason `resolve` requires it: a run with
 * no knowledge clock cannot be reproduced, and a total that cannot be
 * reproduced cannot be defended.
 */
export function priceUsage(
  card: BitemporalRateCard,
  usage: readonly UsageRecord[],
  options: { asOf: InstantInput },
): PricingResult {
  if (options === null || typeof options !== 'object' || options.asOf === undefined || options.asOf === null) {
    throw new RateCardError(
      'priceUsage() requires { asOf }, the instant the card is being read at. Without it the run silently means "whatever the card says right now", which is how a re-run of a closed period returns a number nobody has ever seen before.',
      'badInput',
    );
  }
  return priceNormalized(card, normalize(usage), toInstant(options.asOf, 'asOf'));
}

export interface Invoice {
  readonly id: string;
  readonly periodStart: Instant;
  readonly periodEnd: Instant;
  /** The knowledge instant this invoice was computed at. */
  readonly issuedAsOf: Instant;
  readonly total: Money;
  readonly lines: readonly PricedLine[];
}

export interface RestatedLine {
  readonly sku: string;
  readonly at: Instant;
  readonly ref: string | null;
  readonly fromAssertionId: string;
  readonly toAssertionId: string;
  readonly fromUnitPrice: string;
  readonly toUnitPrice: string;
  readonly fromAmount: Money;
  readonly toAmount: Money;
  /**
   * Why the line moved. `correction` means somebody said the earlier rate
   * was wrong. `schedule` should be impossible on a sealed period, because
   * the card refuses those, so seeing one means the store was edited
   * outside this library.
   */
  readonly reason: AssertionKind;
}

export interface Restatement {
  readonly invoiceId: string;
  readonly issuedAsOf: Instant;
  readonly asOf: Instant;
  readonly originalTotal: Money;
  readonly restatedTotal: Money;
  /** Restated minus original. Negative means money goes back to the customer. */
  readonly delta: Money;
  readonly changedLines: readonly RestatedLine[];
  readonly outcome: 'unchanged' | 'credit' | 'additional-charge';
}

/**
 * Invoices that have been issued, and the usage each one was computed from.
 *
 * Keeping the usage is what makes a restatement possible at all. Re-reading
 * usage out of the metering system at restatement time confounds two
 * different changes, because usage arrives late and gets corrected too, and
 * then a difference in the total cannot be attributed to the rate card or
 * to the meter.
 */
export class InvoiceLedger {
  readonly card: BitemporalRateCard;
  #invoices = new Map<string, { invoice: Invoice; usage: NormalizedUsage[] }>();

  constructor(card: BitemporalRateCard) {
    if (!(card instanceof BitemporalRateCard)) {
      throw new RateCardError(
        'new InvoiceLedger() needs the BitemporalRateCard the invoices will be priced against. The ledger seals periods on that card, and a ledger holding a different card would issue invoices nothing protects.',
        'badInput',
      );
    }
    this.card = card;
  }

  invoiceIds(): readonly string[] {
    return [...this.#invoices.keys()];
  }

  invoice(invoiceId: string): Invoice {
    return this.#require(invoiceId).invoice;
  }

  /**
   * Prices a period, records the result, and seals the period on the card.
   *
   * After this the card will refuse any schedule row that would move the
   * price under this period, and any correction that does will report this
   * invoice as owing a restatement.
   */
  issue(input: {
    invoiceId: string;
    periodStart: InstantInput;
    periodEnd: InstantInput;
    usage: readonly UsageRecord[];
    asOf: InstantInput;
  }): Invoice {
    if (typeof input?.invoiceId !== 'string' || input.invoiceId.length === 0) {
      throw new RateCardError(
        'issue() needs a non-empty invoiceId. Every later question this library can answer, from wouldHaveBilled() to which invoices a correction disturbed, is asked by that id.',
        'badInput',
      );
    }
    if (this.#invoices.has(input.invoiceId)) {
      throw new RateCardError(
        `Invoice ${JSON.stringify(input.invoiceId)} has already been issued, covering ${formatInstant(this.#require(input.invoiceId).invoice.periodStart)} onwards. Re-issuing under the same id would overwrite the record of what was actually sent, which is the one thing a restatement has to compare against. Use restate() to see what the same usage costs now.`,
        'duplicateInvoice',
        { invoiceId: input.invoiceId },
      );
    }
    const periodStart = toInstant(input.periodStart, 'periodStart');
    const periodEnd = toInstant(input.periodEnd, 'periodEnd');
    if (periodEnd <= periodStart) {
      throw new RateCardError(
        `Invoice ${JSON.stringify(input.invoiceId)} was given periodStart ${formatInstant(periodStart)} and periodEnd ${formatInstant(periodEnd)}, which is not after it. Billing periods are half-open, [start, end), so that usage at the boundary instant belongs to exactly one of two consecutive invoices; a period that is empty or reversed contains no instant at all.`,
        'badInput',
        { invoiceId: input.invoiceId, periodStart, periodEnd },
      );
    }
    const asOf = toInstant(input.asOf, 'asOf');
    const usage = normalize(input.usage);
    if (usage.length === 0) {
      throw new RateCardError(
        `Invoice ${JSON.stringify(input.invoiceId)} was issued with no usage. An empty invoice names no skus, so it seals nothing, and the period it claims to cover would stay open to silent repricing. If there was genuinely no usage, there is nothing to protect and nothing to restate.`,
        'badInput',
        { invoiceId: input.invoiceId },
      );
    }

    for (const [index, record] of usage.entries()) {
      if (record.at < periodStart || record.at >= periodEnd) {
        throw new RateCardError(
          `Usage record at index ${index} (sku ${JSON.stringify(record.sku)}) happened at ${formatInstant(record.at)}, outside the period ${formatInstant(periodStart)} to ${formatInstant(periodEnd)} that invoice ${JSON.stringify(input.invoiceId)} covers. The seal this invoice places on the card spans the period, not the usage, so a stray record outside it would be billed here and left unprotected against later repricing, and then billed again by whichever invoice does cover it.`,
          'badInput',
          { invoiceId: input.invoiceId, index, at: record.at, periodStart, periodEnd },
        );
      }
    }

    const skus = [...new Set(usage.map((record) => record.sku))];
    const knownForSkus = this.card.latestKnowledgeFor(skus);
    if (knownForSkus !== null && asOf < knownForSkus) {
      throw new RateCardError(
        `Invoice ${JSON.stringify(input.invoiceId)} was issued as of ${formatInstant(asOf)}, but the card already holds a row for one of its skus known from ${formatInstant(knownForSkus)}. Issuing against a knowledge instant older than facts the system already has bills the customer from a view known to be out of date, and the resulting invoice would be marked as needing a restatement the moment it was created. Issue as of the instant the run actually happened.`,
        'staleKnowledge',
        { invoiceId: input.invoiceId, asOf, latestKnowledge: knownForSkus },
      );
    }

    const priced = priceNormalized(this.card, usage, asOf);
    const invoice: Invoice = {
      id: input.invoiceId,
      periodStart,
      periodEnd,
      issuedAsOf: asOf,
      total: priced.total,
      lines: priced.lines,
    };
    this.card.seal({ invoiceId: invoice.id, skus, periodStart, periodEnd, issuedAsOf: asOf });
    this.#invoices.set(invoice.id, { invoice, usage });
    return invoice;
  }

  /**
   * Re-prices the invoice against the card as it stood when the invoice was
   * issued, and checks that it still reproduces the number that was sent.
   *
   * This is the question a single time axis cannot answer. It is also the
   * strongest check in the library: the answer is required to be identical
   * to the stored total, because two axes plus a knowledge clock that never
   * moves backwards make the past immutable. A mismatch is not a rounding
   * difference, it is evidence that history was edited.
   */
  wouldHaveBilled(invoiceId: string): PricingResult {
    const held = this.#require(invoiceId);
    const replay = priceNormalized(this.card, held.usage, held.invoice.issuedAsOf);
    if (replay.total.minorUnits !== held.invoice.total.minorUnits) {
      throw new RateCardError(
        `Replaying invoice ${JSON.stringify(invoiceId)} as of ${formatInstant(held.invoice.issuedAsOf)} produced ${formatMoney(replay.total)} ${replay.total.currency}, but ${formatMoney(held.invoice.total)} ${held.invoice.total.currency} was invoiced. Reading the card at a past knowledge instant is supposed to be stable forever, so this can only happen if a row was inserted with a knownFrom earlier than the invoice date or an existing row was mutated. Both are refused by this library, which means the assertion store was changed by something else.`,
        'invariant',
        { invoiceId, replayed: formatMoney(replay.total), invoiced: formatMoney(held.invoice.total) },
      );
    }
    return replay;
  }

  /**
   * Prices the invoice's usage again at a later knowledge instant and
   * reports the difference line by line.
   *
   * A restatement is never implicit. This is the only way the total on an
   * issued invoice changes, and it hands back the delta and the reason for
   * every line that moved rather than quietly returning a new number.
   */
  restate(invoiceId: string, options: { asOf: InstantInput }): Restatement {
    const held = this.#require(invoiceId);
    if (options === null || typeof options !== 'object' || options.asOf === undefined || options.asOf === null) {
      throw new RateCardError(
        `restate(${JSON.stringify(invoiceId)}) requires { asOf }, the knowledge instant to restate against. Restating against "now" makes the result depend on when the report was run, so the same restatement produces different numbers on different days.`,
        'badInput',
        { invoiceId },
      );
    }
    const asOf = toInstant(options.asOf, 'asOf');
    if (asOf < held.invoice.issuedAsOf) {
      throw new RateCardError(
        `restate(${JSON.stringify(invoiceId)}) was asked for knowledge instant ${formatInstant(asOf)}, which is before the invoice was issued at ${formatInstant(held.invoice.issuedAsOf)}. Nothing learned after the invoice went out is visible there, so the result could only ever repeat the invoice or contradict it. Use wouldHaveBilled() to reproduce the issued figure.`,
        'badInput',
        { invoiceId, asOf, issuedAsOf: held.invoice.issuedAsOf },
      );
    }

    let replay: PricingResult;
    try {
      replay = priceNormalized(this.card, held.usage, asOf);
    } catch (error) {
      if (error instanceof RateCardError && error.code === 'noRate') {
        throw new RateCardError(
          `Invoice ${JSON.stringify(invoiceId)} cannot be restated as of ${formatInstant(asOf)} because the card no longer prices all of its usage: ${error.message} Revoking a row that a sent invoice was computed from leaves the period with no price, and this library will not fall back to zero or to a neighbouring rate to fill the hole.`,
          'noRate',
          { invoiceId, asOf, cause: error.details },
        );
      }
      throw error;
    }

    const changed: RestatedLine[] = [];
    for (const [index, before] of held.invoice.lines.entries()) {
      const after = replay.lines[index];
      if (after === undefined) {
        throw new RateCardError(
          `Restating invoice ${JSON.stringify(invoiceId)} produced ${replay.lines.length} lines against the ${held.invoice.lines.length} that were invoiced. The stored usage is never modified, so the two runs must line up one to one.`,
          'invariant',
          { invoiceId },
        );
      }
      if (after.assertionId === before.assertionId) continue;
      changed.push({
        sku: before.sku,
        at: before.at,
        ref: before.ref,
        fromAssertionId: before.assertionId,
        toAssertionId: after.assertionId,
        fromUnitPrice: before.unitPrice,
        toUnitPrice: after.unitPrice,
        fromAmount: before.amount,
        toAmount: after.amount,
        reason: after.kind,
      });
    }

    const delta = subtractMoney(replay.total, held.invoice.total);
    return {
      invoiceId,
      issuedAsOf: held.invoice.issuedAsOf,
      asOf,
      originalTotal: held.invoice.total,
      restatedTotal: replay.total,
      delta,
      changedLines: changed,
      outcome: delta.minorUnits === 0n ? 'unchanged' : delta.minorUnits < 0n ? 'credit' : 'additional-charge',
    };
  }

  /**
   * Every issued invoice whose usage now resolves to a different rate row
   * than the one it was billed from.
   *
   * Computed by re-resolving rather than by a flag set when a correction
   * lands, because a flag records that somebody edited the card while this
   * records that the edit actually reached this invoice.
   */
  staleInvoices(asOf: InstantInput): readonly string[] {
    const knowledge = toInstant(asOf, 'asOf');
    const stale: string[] = [];
    for (const [id, held] of this.#invoices) {
      if (knowledge < held.invoice.issuedAsOf) continue;
      let moved = false;
      for (const line of held.invoice.lines) {
        try {
          const rate = this.card.resolve(line.sku, { at: line.at, asOf: knowledge });
          if (rate.assertionId !== line.assertionId) moved = true;
        } catch (error) {
          // A line that can no longer be priced at all is as stale as one
          // whose price moved, and more urgent, so it counts rather than
          // taking the whole report down with it.
          if (error instanceof RateCardError && error.code === 'noRate') moved = true;
          else throw error;
        }
        if (moved) break;
      }
      if (moved) stale.push(id);
    }
    return stale;
  }

  #require(invoiceId: string): { invoice: Invoice; usage: NormalizedUsage[] } {
    const held = this.#invoices.get(invoiceId);
    if (held === undefined) {
      const known = [...this.#invoices.keys()];
      throw new RateCardError(
        `This ledger holds no invoice ${JSON.stringify(invoiceId)}. ${known.length === 0 ? 'No invoices have been issued yet.' : `Issued invoices: ${known.map((id) => JSON.stringify(id)).join(', ')}.`}`,
        'unknownInvoice',
        { invoiceId, known },
      );
    }
    return held;
  }
}
