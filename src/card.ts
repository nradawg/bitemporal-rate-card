import { RateCardError } from './errors.js';
import { Decimal, RoundingMode, parseDecimal, toWholeUnits } from './money.js';
import { Instant, InstantInput, formatInstant, toInstant } from './time.js';

/**
 * How a row came to be recorded.
 *
 * This is the distinction the whole library exists for. A `schedule` says
 * the price changes from a date onward. A `correction` says a row that was
 * already recorded was wrong, and that everything computed from it needs
 * revisiting. On a single time axis those two are the same row: a new price
 * with a past effective date. On two axes they are not, because a
 * correction leaves the row it replaces intact and visible to any query
 * that asks what the card said before the correction landed.
 */
export type AssertionKind = 'schedule' | 'correction';

export interface RateAssertion {
  readonly id: string;
  readonly sku: string;
  /** The price exactly as the caller wrote it. */
  readonly unitPrice: string;
  readonly price: Decimal;
  /** How many units of usage `unitPrice` covers. */
  readonly per: bigint;
  /** Start of the interval of USAGE time this price governs. */
  readonly effectiveFrom: Instant;
  /** The instant the billing system learned this row. */
  readonly knownFrom: Instant;
  /** When a later row replaced this one, or null while it still stands. */
  readonly supersededAt: Instant | null;
  /** The row that replaced this one, or null if it was revoked outright. */
  readonly supersededBy: string | null;
  readonly kind: AssertionKind;
  readonly note: string | null;
}

interface AssertionRecord {
  id: string;
  sku: string;
  unitPrice: string;
  price: Decimal;
  per: bigint;
  effectiveFrom: Instant;
  knownFrom: Instant;
  supersededAt: Instant | null;
  supersededBy: string | null;
  kind: AssertionKind;
  note: string | null;
}

/**
 * A record that a period has been billed and the numbers have left the
 * building.
 *
 * The seal is what lets the card tell a re-run from a restatement. Without
 * it every append looks equally safe, because the card has no idea which
 * spans of usage time somebody has already been charged for.
 */
export interface Seal {
  readonly invoiceId: string;
  readonly skus: readonly string[];
  readonly periodStart: Instant;
  readonly periodEnd: Instant;
  readonly issuedAsOf: Instant;
}

export interface ResolvedRate {
  readonly sku: string;
  readonly assertionId: string;
  readonly unitPrice: string;
  readonly price: Decimal;
  readonly per: bigint;
  readonly effectiveFrom: Instant;
  readonly knownFrom: Instant;
  readonly kind: AssertionKind;
  /** The usage instant that was priced. */
  readonly at: Instant;
  /** The knowledge instant the card was read at. */
  readonly asOf: Instant;
}

export interface RateStep {
  readonly assertionId: string;
  readonly sku: string;
  readonly unitPrice: string;
  readonly per: bigint;
  readonly effectiveFrom: Instant;
  /** Exclusive. Null when this step runs to the end of time. */
  readonly effectiveTo: Instant | null;
}

export interface RateCardOptions {
  /** ISO 4217 code. One card holds one currency. */
  currency: string;
  /** Minor units per major unit, as a power of ten. 2 for USD, 0 for JPY. */
  currencyExponent?: number;
  rounding?: RoundingMode;
}

export interface ScheduleInput {
  sku: string;
  /** A decimal string. See `parseDecimal` for why it is not a number. */
  unitPrice: string;
  /** Units covered by `unitPrice`. Defaults to 1. */
  per?: number | bigint;
  effectiveFrom: InstantInput;
  /** When the billing system learned this price. */
  knownFrom: InstantInput;
  /**
   * Set only when the price genuinely applies to usage that has already
   * happened, and the caller has decided this is a change rather than a
   * correction. The call is still refused if the span it would move has
   * already been invoiced.
   */
  retroactive?: boolean;
  note?: string;
}

export interface CorrectionInput {
  sku: string;
  /** Identifies the row to correct. Must match an in-force row exactly. */
  effectiveFrom: InstantInput;
  unitPrice: string;
  per?: number | bigint;
  knownFrom: InstantInput;
  note?: string;
}

export interface CorrectionResult {
  readonly superseded: RateAssertion;
  readonly replacement: RateAssertion;
  /**
   * Invoices whose usage period this correction reaches into. Each one is
   * now out of date and owes an explicit restatement.
   */
  readonly affectedInvoices: readonly string[];
}

export interface RevocationInput {
  sku: string;
  effectiveFrom: InstantInput;
  knownFrom: InstantInput;
  note?: string;
}

export interface RevocationResult {
  readonly revoked: RateAssertion;
  readonly affectedInvoices: readonly string[];
}

const CURRENCY = /^[A-Z]{3}$/;

function snapshot(record: AssertionRecord): RateAssertion {
  return { ...record };
}

function requireSku(sku: unknown): string {
  if (typeof sku !== 'string' || sku.length === 0) {
    throw new RateCardError(
      `A sku must be a non-empty string, but ${sku === null ? 'null' : typeof sku} was given. The sku is the only thing tying a usage record to a price, so an empty one silently collects usage from every metered thing in the system into a single line.`,
      'badInput',
      { sku: String(sku) },
    );
  }
  return sku;
}

/**
 * A rate card that remembers both when each price applied to usage and when
 * the billing system found out about it.
 *
 * The second axis is the entire point. A card with only the first can
 * answer "what does March cost" but not "what did we say March cost on the
 * first of April", and without that second answer a re-run of a closed
 * period is indistinguishable from a restatement of it.
 */
export class BitemporalRateCard {
  readonly currency: string;
  readonly currencyExponent: number;
  readonly rounding: RoundingMode;

  #assertions: AssertionRecord[] = [];
  #seals: Seal[] = [];
  #sequence = 0;

  constructor(options: RateCardOptions) {
    if (options === null || typeof options !== 'object') {
      throw new RateCardError(
        'new BitemporalRateCard() requires an options object naming at least the currency. There is no default currency, because a card that guesses USD prices a Japanese invoice with two decimal places that do not exist.',
        'badInput',
      );
    }
    if (typeof options.currency !== 'string' || !CURRENCY.test(options.currency)) {
      throw new RateCardError(
        `currency was ${JSON.stringify(options.currency)}, but it must be a three letter uppercase ISO 4217 code such as "USD" or "JPY". The code decides how many minor units make a major one, and a card that does not know that cannot round a line.`,
        'badInput',
        { currency: String(options.currency) },
      );
    }
    const exponent = options.currencyExponent ?? 2;
    if (!Number.isInteger(exponent) || exponent < 0 || exponent > 6) {
      throw new RateCardError(
        `currencyExponent was ${String(options.currencyExponent)}, but it must be a whole number between 0 and 6. It is the power of ten separating minor units from major ones: 2 for USD cents, 0 for JPY, 3 for the three decimal currencies such as KWD.`,
        'badInput',
        { currencyExponent: String(options.currencyExponent) },
      );
    }
    const rounding = options.rounding ?? 'half-even';
    if (rounding !== 'half-even' && rounding !== 'half-up' && rounding !== 'down') {
      throw new RateCardError(
        `rounding was ${JSON.stringify(options.rounding)}, but it must be "half-even", "half-up", or "down". The mode is recorded rather than defaulted per call because changing it changes every historical total, and a total that moves without an assertion moving is a restatement nobody can explain.`,
        'badInput',
        { rounding: String(options.rounding) },
      );
    }
    this.currency = options.currency;
    this.currencyExponent = exponent;
    this.rounding = rounding;
  }

  /**
   * The newest knowledge instant this card holds, or null while it is
   * empty. Appends may not go backwards past it.
   *
   * Supersessions count as well as insertions. A revocation records no new
   * row, only a `supersededAt` on an old one, but it is still something the
   * billing system learned at that instant, and letting a later append sit
   * behind it would make the knowledge axis go backwards through the side
   * door.
   */
  latestKnowledge(): Instant | null {
    return this.#latestOf(this.#assertions);
  }

  /** The same, restricted to a set of skus, which is what invoicing cares about. */
  latestKnowledgeFor(skus: readonly string[]): Instant | null {
    const wanted = new Set(skus);
    return this.#latestOf(this.#assertions.filter((record) => wanted.has(record.sku)));
  }

  #latestOf(records: readonly AssertionRecord[]): Instant | null {
    let latest: Instant | null = null;
    for (const record of records) {
      if (latest === null || record.knownFrom > latest) latest = record.knownFrom;
      if (record.supersededAt !== null && record.supersededAt > latest) latest = record.supersededAt;
    }
    return latest;
  }

  /** Every row ever recorded, superseded ones included. This is the audit trail. */
  assertions(): readonly RateAssertion[] {
    return this.#assertions.map(snapshot);
  }

  seals(): readonly Seal[] {
    return this.#seals.map((seal) => ({ ...seal, skus: [...seal.skus] }));
  }

  /**
   * Records a price that takes effect from a date onward.
   *
   * A schedule row whose `effectiveFrom` is earlier than its `knownFrom` is
   * refused unless the caller says otherwise, because that row is written
   * identically for two edits with opposite meanings. See the error text.
   */
  schedule(input: ScheduleInput): RateAssertion {
    const sku = requireSku(input?.sku);
    const price = parseDecimal(input.unitPrice, `unitPrice for sku ${JSON.stringify(sku)}`);
    if (price.digits < 0n) {
      throw new RateCardError(
        `unitPrice for sku ${JSON.stringify(sku)} was ${JSON.stringify(input.unitPrice)}, which is negative. A negative rate makes usage reduce the bill, so a stray minus sign turns a busy month into a refund. Model discounts and credits as separate adjustments against the invoice rather than as a negative price on the meter.`,
        'badInput',
        { sku, unitPrice: input.unitPrice },
      );
    }
    const per = toWholeUnits(input.per ?? 1, `per for sku ${JSON.stringify(sku)}`, false);
    const effectiveFrom = toInstant(input.effectiveFrom, 'effectiveFrom');
    const knownFrom = toInstant(input.knownFrom, 'knownFrom');
    this.#requireMonotonicKnowledge(knownFrom);

    if (effectiveFrom < knownFrom && input.retroactive !== true) {
      throw new RateCardError(
        `schedule() for sku ${JSON.stringify(sku)} was given effectiveFrom ${formatInstant(effectiveFrom)}, which is earlier than knownFrom ${formatInstant(knownFrom)}, so the row reaches back over usage that has already happened. A row of that shape is ambiguous, because it is written identically whether it is a correction (the price recorded for that period was wrong, and every bill computed from it must be restated) or a genuine backdated change (the price really did change for a period nobody has billed yet). Those two have opposite consequences for money that has already been invoiced, so this library will not guess between them. Call correct() if the earlier row was wrong and past invoices should be restated, or pass retroactive: true if this is a real backdated change, in which case the call is still refused should it move the price under any period already invoiced.`,
        'retroactiveSchedule',
        { sku, effectiveFrom, knownFrom },
      );
    }

    const clash = this.#visible(sku, knownFrom).find((row) => row.effectiveFrom === effectiveFrom);
    if (clash !== undefined) {
      throw new RateCardError(
        `schedule() for sku ${JSON.stringify(sku)} would add a second price effective from ${formatInstant(effectiveFrom)}, where row ${clash.id} (${clash.unitPrice} per ${clash.per.toString()}) already stands. Two rows claiming the same instant leave the resolver picking by insertion order, which means a bill that changes when an unrelated import reorders the card. If the standing row is wrong, call correct(), which supersedes it and keeps it readable at the knowledge times where it was in force.`,
        'duplicateEffectiveDate',
        { sku, effectiveFrom, existing: clash.id },
      );
    }

    const span = this.#spanOf(sku, effectiveFrom, knownFrom, null);
    const blocked = this.#sealsOverlapping(sku, span.from, span.to);
    if (blocked.length > 0) {
      throw new RateCardError(
        this.#sealedMessage('schedule()', sku, span, blocked),
        'sealedPeriod',
        { sku, from: span.from, to: span.to, invoices: blocked.map((seal) => seal.invoiceId) },
      );
    }

    return snapshot(
      this.#append({
        sku,
        unitPrice: input.unitPrice,
        price,
        per,
        effectiveFrom,
        knownFrom,
        kind: 'schedule',
        note: input.note ?? null,
      }),
    );
  }

  /**
   * Replaces a row that was recorded wrongly, without erasing it.
   *
   * The superseded row keeps its `knownFrom` and gains a `supersededAt`, so
   * a query as of any instant in between still returns the wrong price,
   * which is the right answer to "what did we bill from". That is the
   * difference between a correction and a rewrite, and it is why a
   * restatement can be computed at all.
   */
  correct(input: CorrectionInput): CorrectionResult {
    const sku = requireSku(input?.sku);
    const effectiveFrom = toInstant(input.effectiveFrom, 'effectiveFrom');
    const knownFrom = toInstant(input.knownFrom, 'knownFrom');
    const price = parseDecimal(input.unitPrice, `unitPrice for sku ${JSON.stringify(sku)}`);
    if (price.digits < 0n) {
      throw new RateCardError(
        `unitPrice for sku ${JSON.stringify(sku)} was ${JSON.stringify(input.unitPrice)}, which is negative. A correction to a negative rate would turn every already-billed unit into a credit, which is never what a typo fix means.`,
        'badInput',
        { sku, unitPrice: input.unitPrice },
      );
    }
    const per = toWholeUnits(input.per ?? 1, `per for sku ${JSON.stringify(sku)}`, false);
    this.#requireMonotonicKnowledge(knownFrom);

    const target = this.#requireTarget(sku, effectiveFrom, knownFrom, 'correct()');
    if (target.price.digits === price.digits && target.price.scale === price.scale && target.per === per) {
      throw new RateCardError(
        `correct() for sku ${JSON.stringify(sku)} effective ${formatInstant(effectiveFrom)} was given ${JSON.stringify(input.unitPrice)} per ${per.toString()}, which is already the price in force on row ${target.id}. A correction that changes nothing still supersedes the row it names, which marks every invoice over that span as needing a restatement and sends somebody chasing a difference of zero. If the intent was to record a note or a re-approval, keep that outside the rate card.`,
        'badInput',
        { sku, effectiveFrom, unitPrice: input.unitPrice },
      );
    }

    const span = this.#spanOf(sku, effectiveFrom, knownFrom, target.id);
    const affected = this.#sealsOverlapping(sku, span.from, span.to).map((seal) => seal.invoiceId);

    const replacement = this.#append({
      sku,
      unitPrice: input.unitPrice,
      price,
      per,
      effectiveFrom,
      knownFrom,
      kind: 'correction',
      note: input.note ?? null,
    });
    target.supersededAt = knownFrom;
    target.supersededBy = replacement.id;

    return { superseded: snapshot(target), replacement: snapshot(replacement), affectedInvoices: affected };
  }

  /**
   * Withdraws a row that should never have been recorded, leaving whatever
   * came before it in force.
   *
   * Revoking is not the same as correcting to the previous price: the
   * previous row simply resumes, and if there is no previous row then the
   * span has no price at all and anything that tries to bill it fails
   * loudly. That is deliberate. A revoked row that quietly falls back to
   * zero would turn a data-entry mistake into free usage.
   */
  revoke(input: RevocationInput): RevocationResult {
    const sku = requireSku(input?.sku);
    const effectiveFrom = toInstant(input.effectiveFrom, 'effectiveFrom');
    const knownFrom = toInstant(input.knownFrom, 'knownFrom');
    this.#requireMonotonicKnowledge(knownFrom);

    const target = this.#requireTarget(sku, effectiveFrom, knownFrom, 'revoke()');
    const span = this.#spanOf(sku, effectiveFrom, knownFrom, target.id);
    const affected = this.#sealsOverlapping(sku, span.from, span.to).map((seal) => seal.invoiceId);
    target.supersededAt = knownFrom;
    target.supersededBy = null;
    if (input.note !== undefined) target.note = input.note;
    return { revoked: snapshot(target), affectedInvoices: affected };
  }

  /**
   * The price for one usage instant, read at one knowledge instant.
   *
   * Both are required and neither has a default. Defaulting `asOf` to the
   * current time is the single decision that makes a re-run of a closed
   * period silently reprice it, so it is not available even as an opt-in
   * shorthand. Callers who really do want the newest view pass
   * `card.latestKnowledge()`, which reads as the deliberate choice it is.
   */
  resolve(sku: string, query: { at: InstantInput; asOf: InstantInput }): ResolvedRate {
    requireSku(sku);
    if (query === null || typeof query !== 'object') {
      throw new RateCardError(
        `resolve() for sku ${JSON.stringify(sku)} needs a query naming both clocks: { at, asOf }. Reading a bitemporal card with one timestamp is the bug this library exists to prevent.`,
        'badInput',
        { sku },
      );
    }
    // Checked at runtime as well as in the type, because the callers that
    // get this wrong are the ones reaching in from plain JavaScript, and
    // the failure mode of a missing asOf is a wrong number rather than a
    // crash.
    if (query.asOf === undefined || query.asOf === null) {
      throw new RateCardError(
        `resolve() for sku ${JSON.stringify(sku)} was called without asOf, the knowledge clock. The usage clock alone cannot tell a re-run apart from a restatement: re-pricing a closed period against whatever the card says today returns a number that may differ from the one already invoiced, with nothing anywhere recording that it changed. Pass the instant the bill was computed at, or card.latestKnowledge() if the newest view is genuinely what you want.`,
        'badInput',
        { sku },
      );
    }
    const at = toInstant(query.at, 'at');
    const asOf = toInstant(query.asOf, 'asOf');

    const visible = this.#visible(sku, asOf);
    if (visible.length === 0) {
      const everKnown = this.#assertions.filter((row) => row.sku === sku);
      if (everKnown.length === 0) {
        throw new RateCardError(
          `The rate card holds no rows at all for sku ${JSON.stringify(sku)}, so usage at ${formatInstant(at)} cannot be priced. Pricing unknown usage at zero would hide a metering change that nobody costed; add a rate for the sku or drop the usage before billing.`,
          'noRate',
          { sku, at, asOf },
        );
      }
      let earliest = everKnown[0]!.knownFrom;
      for (const row of everKnown) if (row.knownFrom < earliest) earliest = row.knownFrom;
      throw new RateCardError(
        `As of ${formatInstant(asOf)} the rate card knew nothing about sku ${JSON.stringify(sku)}; its first row became known at ${formatInstant(earliest)}, and every row known by now has since been superseded or revoked. This is a question about the past, and the honest answer is that the billing system could not have priced this usage then.`,
        'noRate',
        { sku, at, asOf, earliestKnownFrom: earliest },
      );
    }

    const covering = visible.filter((row) => row.effectiveFrom <= at);
    if (covering.length === 0) {
      let earliest = visible[0]!.effectiveFrom;
      for (const row of visible) if (row.effectiveFrom < earliest) earliest = row.effectiveFrom;
      throw new RateCardError(
        `Usage for sku ${JSON.stringify(sku)} at ${formatInstant(at)} falls before the first price the card held as of ${formatInstant(asOf)}, which takes effect at ${formatInstant(earliest)}. Stretching the earliest rate backwards would invent a price for a period nobody agreed one for, so this is refused. Either add a row covering the earlier period or exclude the usage from the run.`,
        'noRate',
        { sku, at, asOf, earliestEffectiveFrom: earliest },
      );
    }

    let best = covering[0]!;
    for (const row of covering) if (row.effectiveFrom > best.effectiveFrom) best = row;
    const ties = covering.filter((row) => row.effectiveFrom === best.effectiveFrom);
    if (ties.length > 1) {
      throw new RateCardError(
        `Two rows for sku ${JSON.stringify(sku)} are both in force at ${formatInstant(at)} as of ${formatInstant(asOf)}: ${ties.map((row) => `${row.id} at ${row.unitPrice} per ${row.per.toString()}`).join(' and ')}. Picking either one would make the invoice depend on the order rows were loaded in. Supersede one of them with correct() or revoke().`,
        'ambiguousRate',
        { sku, at, asOf, rows: ties.map((row) => row.id) },
      );
    }

    return {
      sku,
      assertionId: best.id,
      unitPrice: best.unitPrice,
      price: best.price,
      per: best.per,
      effectiveFrom: best.effectiveFrom,
      knownFrom: best.knownFrom,
      kind: best.kind,
      at,
      asOf,
    };
  }

  /** The whole price staircase for one sku, as it looked at one knowledge instant. */
  timeline(sku: string, asOf: InstantInput): readonly RateStep[] {
    requireSku(sku);
    const knowledge = toInstant(asOf, 'asOf');
    const rows = [...this.#visible(sku, knowledge)].sort((a, b) => a.effectiveFrom - b.effectiveFrom);
    return rows.map((row, index) => ({
      assertionId: row.id,
      sku: row.sku,
      unitPrice: row.unitPrice,
      per: row.per,
      effectiveFrom: row.effectiveFrom,
      effectiveTo: rows[index + 1]?.effectiveFrom ?? null,
    }));
  }

  /**
   * Marks a usage span as billed. Called by the ledger when an invoice is
   * issued; call it directly only when invoices are issued elsewhere and
   * this card still needs to know which spans are closed.
   */
  seal(input: {
    invoiceId: string;
    skus: readonly string[];
    periodStart: InstantInput;
    periodEnd: InstantInput;
    issuedAsOf: InstantInput;
  }): Seal {
    if (typeof input?.invoiceId !== 'string' || input.invoiceId.length === 0) {
      throw new RateCardError(
        'seal() needs a non-empty invoiceId. The id is what an error message names when a later edit is refused, and "undefined has already been invoiced" tells nobody which invoice to go and look at.',
        'badInput',
      );
    }
    if (this.#seals.some((seal) => seal.invoiceId === input.invoiceId)) {
      throw new RateCardError(
        `Invoice ${JSON.stringify(input.invoiceId)} has already sealed a period on this card. Sealing it twice would leave two records of what was billed, and a later correction would report the same invoice twice as needing a restatement.`,
        'duplicateInvoice',
        { invoiceId: input.invoiceId },
      );
    }
    const periodStart = toInstant(input.periodStart, 'periodStart');
    const periodEnd = toInstant(input.periodEnd, 'periodEnd');
    if (periodEnd <= periodStart) {
      throw new RateCardError(
        `Invoice ${JSON.stringify(input.invoiceId)} was sealed with periodStart ${formatInstant(periodStart)} and periodEnd ${formatInstant(periodEnd)}, which is not after it. The period is half-open, so an empty or reversed one covers no usage instant at all and would leave the invoice unprotected against later edits.`,
        'badInput',
        { invoiceId: input.invoiceId, periodStart, periodEnd },
      );
    }
    if (!Array.isArray(input.skus) || input.skus.length === 0) {
      throw new RateCardError(
        `Invoice ${JSON.stringify(input.invoiceId)} was sealed without any skus. A seal names the meters that were billed, and one covering no meters protects nothing.`,
        'badInput',
        { invoiceId: input.invoiceId },
      );
    }
    const seal: Seal = {
      invoiceId: input.invoiceId,
      skus: [...new Set(input.skus.map(requireSku))],
      periodStart,
      periodEnd,
      issuedAsOf: toInstant(input.issuedAsOf, 'issuedAsOf'),
    };
    this.#seals.push(seal);
    return { ...seal, skus: [...seal.skus] };
  }

  #append(fields: Omit<AssertionRecord, 'id' | 'supersededAt' | 'supersededBy'>): AssertionRecord {
    this.#sequence += 1;
    const record: AssertionRecord = {
      id: `rate-${this.#sequence}`,
      supersededAt: null,
      supersededBy: null,
      ...fields,
    };
    this.#assertions.push(record);
    return record;
  }

  #visible(sku: string, asOf: Instant): AssertionRecord[] {
    // Half-open on the knowledge axis as well as the usage axis: a row is
    // visible from knownFrom inclusive until supersededAt exclusive, so the
    // instant a correction lands belongs to the correction and to nothing
    // else. Closed intervals would make that one instant return two prices.
    return this.#assertions.filter(
      (row) => row.sku === sku && row.knownFrom <= asOf && (row.supersededAt === null || asOf < row.supersededAt),
    );
  }

  #requireMonotonicKnowledge(knownFrom: Instant): void {
    const latest = this.latestKnowledge();
    if (latest !== null && knownFrom < latest) {
      throw new RateCardError(
        `knownFrom ${formatInstant(knownFrom)} is earlier than ${formatInstant(latest)}, the newest knowledge instant this card already holds. The knowledge axis records when a fact became visible to the billing system, and every as-of query, every issued invoice, and wouldHaveBilled() are all reproducible only because that axis never moves backwards. A row inserted as though it had been known earlier changes the answer to questions that were already answered, including totals a customer has seen. Load rows in the order the billing system learned them, and use effectiveFrom, not knownFrom, to say that a price applies to an earlier period.`,
        'nonMonotonicKnowledge',
        { knownFrom, latestKnowledge: latest },
      );
    }
  }

  #requireTarget(sku: string, effectiveFrom: Instant, knownFrom: Instant, caller: string): AssertionRecord {
    const visible = this.#visible(sku, knownFrom);
    const target = visible.find((row) => row.effectiveFrom === effectiveFrom);
    if (target === undefined) {
      const available = visible
        .map((row) => row.effectiveFrom)
        .sort((a, b) => a - b)
        .map(formatInstant);
      throw new RateCardError(
        `${caller} names sku ${JSON.stringify(sku)} effective from ${formatInstant(effectiveFrom)}, but no row with that effective date was in force as of ${formatInstant(knownFrom)}. ${available.length === 0 ? 'The card held no rows for that sku at that time.' : `Rows in force then start at ${available.join(', ')}.`} A correction has to name the row it replaces exactly, because guessing the nearest one would supersede a price that was never wrong.`,
        'unknownAssertion',
        { sku, effectiveFrom, knownFrom, available },
      );
    }
    return target;
  }

  /**
   * The span of usage time a row governs: from its own effective date until
   * the next one, or forever if it is the last.
   *
   * This, not the effective date alone, is what has to be checked against
   * the seals. A row dated inside a sealed period obviously moves money,
   * but so does one dated well before it whose span runs through, and so
   * does revoking a row and letting the previous price flood forward.
   */
  #spanOf(
    sku: string,
    effectiveFrom: Instant,
    asOf: Instant,
    excludeId: string | null,
  ): { from: Instant; to: Instant | null } {
    let next: Instant | null = null;
    for (const row of this.#visible(sku, asOf)) {
      if (row.id === excludeId) continue;
      if (row.effectiveFrom <= effectiveFrom) continue;
      if (next === null || row.effectiveFrom < next) next = row.effectiveFrom;
    }
    return { from: effectiveFrom, to: next };
  }

  #sealsOverlapping(sku: string, from: Instant, to: Instant | null): Seal[] {
    return this.#seals.filter(
      (seal) => seal.skus.includes(sku) && from < seal.periodEnd && (to === null || to > seal.periodStart),
    );
  }

  #sealedMessage(caller: string, sku: string, span: { from: Instant; to: Instant | null }, blocked: Seal[]): string {
    const spanText = `${formatInstant(span.from)} until ${span.to === null ? 'the end of time' : formatInstant(span.to)}`;
    const invoiceText = blocked
      .map(
        (seal) =>
          `${JSON.stringify(seal.invoiceId)} (issued as of ${formatInstant(seal.issuedAsOf)}, covering ${formatInstant(seal.periodStart)} to ${formatInstant(seal.periodEnd)})`,
      )
      .join(', ');
    return `${caller} for sku ${JSON.stringify(sku)} would set the price over ${spanText}, and that span overlaps ${blocked.length === 1 ? 'an invoice that has already been issued' : 'invoices that have already been issued'}: ${invoiceText}. Moving the rate under a bill the customer has already received rewrites a number they have seen: a later re-run would return a different total, and nothing in the card would record that the total had ever been anything else. If the rate that was invoiced was genuinely wrong, call correct(), which supersedes the earlier row instead of replacing it and leaves the ledger able to report the difference as an explicit restatement.`;
  }
}
